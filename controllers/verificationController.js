'use strict';

const mongoose = require('mongoose');
const {randomUUID}=require('node:crypto');
const VerificationExtraRequest=require('../models/VerificationExtraRequest');
const {EXTRA_KINDS,validRequest,requestId,extraRequestsEnabled,activeExtraRequest}=require('../utils/extraVerificationPolicy');
const User = require('../models/User');
const VerificationDocument = require('../models/VerificationDocument');
const VerificationFile = require('../models/VerificationFile');
const { parseImageDataUrl, IMAGE_MESSAGES } = require('../utils/imageUpload');
const {
  isDocumentEncryptionConfigured,
  encryptDocument,
  decryptDocument,
} = require('../utils/documentCrypto');
const {
  PENDING_RETENTION_DAYS,
  DECIDED_RETENTION_DAYS,
  getRequiredKinds,
  expiryAfterDays,
  isFullyApproved,
} = require('../utils/verificationRules');
const { createAuditLog } = require('./adminAuditController');

// La production désactive la création automatique des index : sans l'index d'expiration,
// les fichiers ne seraient jamais effacés. On le crée donc avant le premier envoi.
let fileIndexesReady = null;
const ensureFileIndexes = () => {
  if (!fileIndexesReady) {
    fileIndexesReady = VerificationFile.createIndexes().catch((error) => {
      fileIndexesReady = null;
      throw error;
    });
  }
  return fileIndexesReady;
};

const isValidId = (value) => mongoose.Types.ObjectId.isValid(String(value || ''));

const toPublicDocument = (doc) => ({
  id: String(doc._id),
  kind: doc.kind,
  status: doc.status,
  createdAt: doc.createdAt,
  reviewedAt: doc.reviewedAt,
  rejectionReason: doc.rejectionReason || '',
  fileExpiresAt: doc.fileExpiresAt,
});

/** Dernière pièce envoyée pour chaque type. */
const latestByKind = (documents) => {
  const latest = new Map();
  for (const doc of documents) {
    if (!latest.has(doc.kind)) latest.set(doc.kind, doc);
  }
  return [...latest.values()];
};

const notConfigured = (res) =>
  res.status(503).json({
    success: false,
    code: 'VERIFICATION_NOT_CONFIGURED',
    message: 'L’envoi de documents n’est pas encore disponible.',
  });

/** GET /api/verification/me — pièces demandées et état de chacune. */
const getMyVerification = async (req, res) => {
  res.set('Cache-Control','no-store');
  try {
    const required = getRequiredKinds(req.user.role);
    const documents = latestByKind(
      await VerificationDocument.find({ user: req.user._id }).sort({ createdAt: -1 })
    );
    const extraRequests=extraRequestsEnabled() ? (await VerificationExtraRequest.find({user:req.user._id,role:req.user.role,revokedAt:null,expiresAt:{$gt:new Date()}}).select('user role kind activityCountry activityStatus expiresAt revokedAt requestVersion').lean())
      .filter(request=>activeExtraRequest(request,req.user,request.kind))
      .map(({kind,activityCountry,activityStatus,expiresAt})=>({kind,activityCountry,activityStatus,expiresAt})) : [];
    return res.json({
      success: true,
      available: isDocumentEncryptionConfigured(),
      extraRequests,
      extraRequestsEnabled:extraRequestsEnabled()&&isDocumentEncryptionConfigured(),
      required,
      documents: documents.map(toPublicDocument),
      verified: isFullyApproved(req.user.role, documents),
      retention: { pendingDays: PENDING_RETENTION_DAYS, decidedDays: DECIDED_RETENTION_DAYS },
    });
  } catch (error) {
    console.error('Get verification error:', error.message);
    return res.status(500).json({ success: false, message: 'Erreur serveur.' });
  }
};

/** POST /api/verification/documents — { kind, dataUrl, consent: true }. */
const uploadMyDocument = async (req, res) => {
  let extraLock=null;
  try {
    if (!isDocumentEncryptionConfigured()) return notConfigured(res);

    const kind = String(req.body?.kind || '').trim();
    const requiredKind = getRequiredKinds(req.user.role).includes(kind);
    const extraKind = extraRequestsEnabled() && EXTRA_KINDS.includes(kind);
    if (!requiredKind && !extraKind) {
      return res.status(400).json({ success: false, code: 'DOCUMENT_KIND', message: 'Type de document non demandé.' });
    }
    if (req.body?.consent !== true) {
      return res.status(400).json({
        success: false,
        code: 'CONSENT_REQUIRED',
        message: 'Ton accord est nécessaire pour envoyer ce document.',
      });
    }

    const parsed = parseImageDataUrl(req.body?.dataUrl);
    if (parsed.error) {
      return res.status(parsed.error === 'IMAGE_TOO_LARGE' ? 413 : 422).json({
        success: false,
        code: parsed.error,
        message: IMAGE_MESSAGES[parsed.error],
      });
    }

    if(extraKind) {
      const now=new Date(), id=requestId(req.user._id,kind), token=randomUUID();
      const request=await VerificationExtraRequest.findById(id).lean();
      if(!activeExtraRequest(request,req.user,kind,now)) return res.status(403).json({success:false,code:'DOCUMENT_NOT_REQUESTED',message:'Cette pièce complémentaire n’a pas été demandée ou la demande a expiré.'});
      // Native atomic _id update serializes uploads and rechecks expiry/ownership.
      const locked=await VerificationExtraRequest.findOneAndUpdate({_id:id,user:req.user._id,role:req.user.role,kind,activityCountry:request.activityCountry,activityStatus:request.activityStatus,requestVersion:request.requestVersion,revokedAt:null,expiresAt:{$gt:now},lockUntil:{$lte:now}},
        {$set:{lockToken:token,lockUntil:new Date(now.getTime()+15*60*1000)}},{new:true});
      if(!locked) return res.status(409).json({success:false,code:'DOCUMENT_REQUEST_BUSY',message:'Une autre opération est en cours.'});
      extraLock={id,token};
    }
    const previous = await VerificationDocument.find({ user: req.user._id, kind });
    if (previous.some((doc) => doc.status === 'approved')) {
      return res.status(409).json({
        success: false,
        code: 'DOCUMENT_ALREADY_APPROVED',
        message: 'Ce document est déjà validé.',
      });
    }

    await ensureFileIndexes();

    const fileExpiresAt = expiryAfterDays(PENDING_RETENTION_DAYS);
    const document = await VerificationDocument.create({
      user: req.user._id,
      kind,
      contentType: parsed.contentType,
      size: parsed.data.length,
      consentAt: new Date(),
      fileExpiresAt,
    });

    try {
      const encrypted = encryptDocument(parsed.data);
      await VerificationFile.create({ document: document._id, ...encrypted, expiresAt: fileExpiresAt });
    } catch (fileError) {
      await VerificationDocument.deleteOne({ _id: document._id }).catch(() => {});
      throw fileError;
    }

    // Une nouvelle pièce remplace les précédentes du même type (en attente ou refusées).
    const replaced = previous.map((doc) => doc._id);
    if (replaced.length) {
      await VerificationFile.deleteMany({ document: { $in: replaced } });
      await VerificationDocument.deleteMany({ _id: { $in: replaced } });
    }

    return res.status(201).json({ success: true, document: toPublicDocument(document) });
  } catch (error) {
    console.error('VERIFICATION_UPLOAD_FAILED');
    return res.status(500).json({ success: false, message: 'Erreur serveur.' });
  } finally {
    if(extraLock) await VerificationExtraRequest.updateOne({_id:extraLock.id,lockToken:extraLock.token},{$set:{lockUntil:new Date(0),lockToken:''}}).catch(()=>console.error('VERIFICATION_LOCK_RELEASE_FAILED'));
  }
};

/** DELETE /api/verification/documents/:id — le partenaire retire une pièce non validée. */
const deleteMyDocument = async (req, res) => {
  try {
    if (!isValidId(req.params.id)) return res.status(404).json({ success: false, message: 'Document introuvable.' });
    const document = await VerificationDocument.findOne({ _id: req.params.id, user: req.user._id });
    if (!document) return res.status(404).json({ success: false, message: 'Document introuvable.' });
    if (document.status === 'approved') {
      return res.status(409).json({
        success: false,
        code: 'DOCUMENT_ALREADY_APPROVED',
        message: 'Un document validé ne peut pas être retiré ici. Écris au support.',
      });
    }
    await VerificationFile.deleteOne({ document: document._id });
    await VerificationDocument.deleteOne({ _id: document._id });
    return res.json({ success: true });
  } catch (error) {
    console.error('Delete verification document error:', error.message);
    return res.status(500).json({ success: false, message: 'Erreur serveur.' });
  }
};

const audit = async (req, action, document, owner, details, metadata = {}) => {
  try {
    await createAuditLog({
      adminId: req.user._id,
      action,
      targetType: owner?.role === 'livreur' ? 'driver' : 'user',
      targetId: owner?._id || document.user,
      targetLabel: `${owner?.name || ''} <${owner?.email || ''}>`,
      details,
      metadata: { documentId: String(document._id), kind: document.kind, ...metadata },
      ipAddress: String(req.headers?.['x-forwarded-for'] || req.ip || '').split(',')[0].trim(),
      userAgent: String(req.headers?.['user-agent'] || '').slice(0, 500),
    });
  } catch (error) {
    console.error('Verification audit error:', error.message);
  }
};

/** ADMIN — GET /api/admin/verification?status=pending */
const listDocuments = async (req, res) => {
  try {
    const status = ['pending', 'approved', 'rejected'].includes(String(req.query?.status))
      ? String(req.query.status)
      : 'pending';
    const documents = await VerificationDocument.find({ status })
      .sort({ createdAt: status === 'pending' ? 1 : -1 })
      .limit(100)
      .populate('user', 'name email role phone');
    const fileIds = new Set(
      (await VerificationFile.find({ document: { $in: documents.map((d) => d._id) } }).select('document'))
        .map((file) => String(file.document))
    );
    return res.json({
      success: true,
      extraRequestsEnabled: extraRequestsEnabled()&&isDocumentEncryptionConfigured(),
      items: documents.map((doc) => ({
        ...toPublicDocument(doc),
        fileAvailable: fileIds.has(String(doc._id)),
        user: doc.user
          ? { id: String(doc.user._id), name: doc.user.name, email: doc.user.email, role: doc.user.role, phone: doc.user.phone || '' }
          : null,
      })),
    });
  } catch (error) {
    console.error('List verification documents error:', error.message);
    return res.status(500).json({ success: false, message: 'Erreur serveur.' });
  }
};

/** ADMIN — GET /api/admin/verification/:id/file : la pièce déchiffrée, chaque consultation est tracée. */
const getDocumentFile = async (req, res) => {
  try {
    if (!isValidId(req.params.id)) return res.status(404).json({ success: false, message: 'Document introuvable.' });
    const document = await VerificationDocument.findById(req.params.id).populate('user', 'name email role');
    if (!document) return res.status(404).json({ success: false, message: 'Document introuvable.' });
    const file = await VerificationFile.findOne({ document: document._id });
    if (!file) {
      return res.status(410).json({
        success: false,
        code: 'DOCUMENT_FILE_DELETED',
        message: 'Le fichier a été effacé (durée de conservation dépassée).',
      });
    }
    const plain = decryptDocument(file);
    await audit(req, 'view_verification_document', document, document.user, 'Consultation d’une pièce justificative.');
    res.set('Cache-Control', 'no-store');
    return res.json({
      success: true,
      dataUrl: `data:${document.contentType};base64,${plain.toString('base64')}`,
    });
  } catch (error) {
    console.error('Get verification file error:', error.message);
    return res.status(500).json({ success: false, message: 'Erreur serveur.' });
  }
};

/** ADMIN — PATCH /api/admin/verification/:id { decision: 'approved' | 'rejected', reason } */
const reviewDocument = async (req, res) => {
  try {
    if (!isValidId(req.params.id)) return res.status(404).json({ success: false, message: 'Document introuvable.' });
    const decision = String(req.body?.decision || '');
    const reason = String(req.body?.reason || '').trim().slice(0, 500);
    if (!['approved', 'rejected'].includes(decision)) {
      return res.status(400).json({ success: false, message: 'Décision invalide.' });
    }
    if (decision === 'rejected' && reason.length < 3) {
      return res.status(400).json({ success: false, message: 'Indique le motif du refus.' });
    }

    const fileExpiresAt = expiryAfterDays(DECIDED_RETENTION_DAYS);
    const document = await VerificationDocument.findOneAndUpdate(
      { _id: req.params.id, status: 'pending' },
      {
        status: decision,
        reviewedBy: req.user._id,
        reviewedAt: new Date(),
        rejectionReason: decision === 'rejected' ? reason : '',
        fileExpiresAt,
      },
      { new: true }
    );
    if (!document) {
      return res.status(409).json({ success: false, message: 'Ce document a déjà été traité.' });
    }
    await VerificationFile.updateOne({ document: document._id }, { expiresAt: fileExpiresAt });

    const owner = await User.findById(document.user);
    let verified = false;
    if (owner && decision === 'approved' && getRequiredKinds(owner.role).includes(document.kind)) {
      const all = await VerificationDocument.find({ user: owner._id });
      const approved = (kind) => all.some((doc) => doc.kind === kind && doc.status === 'approved');
      verified = isFullyApproved(owner.role, all);
      if (owner.role === 'livreur') {
        owner.isIdentityVerified = approved('identity');
        owner.isWorkAuthorized = approved('work_permit');
      } else if (verified) {
        owner.isIdentityVerified = true;
        owner.isWorkAuthorized = true;
      }
      await owner.save();
    }

    await audit(
      req,
      decision === 'approved' ? 'approve_verification_document' : 'reject_verification_document',
      document,
      owner,
      decision === 'approved' ? 'Pièce justificative acceptée.' : `Pièce justificative refusée : ${reason}`,
      { verified }
    );

    // Le partenaire n'avait aucun moyen de savoir qu'une pièce était traitée : notification (échec silencieux).
    try {
      const { sendPushToUser } = require('../utils/pushNotifications');
      await sendPushToUser(document.user, {
        title: 'Afroeat',
        body:
          decision === 'approved'
            ? 'Une de tes pièces justificatives a été acceptée.'
            : `Une de tes pièces a été refusée : ${String(reason || '').slice(0, 120)}. Tu peux la renvoyer.`,
        data: { type: 'verification_decision', decision, kind: document.kind },
      });
    } catch (notifyError) {
      console.warn('Notification de décision de vérification non envoyée :', notifyError.message);
    }

    return res.json({ success: true, document: toPublicDocument(document), verified });
  } catch (error) {
    console.error('Review verification document error:', error.message);
    return res.status(500).json({ success: false, message: 'Erreur serveur.' });
  }
};

/** Admin explicitly requests one conditional document; no approval or legal classification implied. */
const createExtraRequest=async(req,res)=>{
  res.set('Cache-Control','no-store');
  try {
    if(!extraRequestsEnabled()||!isDocumentEncryptionConfigured()) return res.status(503).json({success:false,code:'EXTRA_REQUESTS_DISABLED',message:'Demandes complémentaires non activées.'});
    if(req.user?.role!=='admin') return res.status(403).json({success:false,message:'Accès refusé.'});
    const {userId,kind,activityCountry,activityStatus,confirm}=req.body||{};
    if(typeof userId!=='string'||!/^[a-f0-9]{24}$/i.test(userId)||confirm!==true) return res.status(400).json({success:false,message:'Demande non confirmée.'});
    const owner=await User.findById(userId).select('_id role accountStatus');
    if(!owner||['deleted','suspended','rejected'].includes(owner.accountStatus)||!validRequest({role:owner.role,status:activityStatus,country:activityCountry,kind})) return res.status(400).json({success:false,message:'Pièce non applicable au pays et statut indiqués.'});
    if(await VerificationDocument.exists({user:owner._id,kind,status:{$in:['pending','approved']}})) return res.status(409).json({success:false,message:'Une pièce est déjà en attente ou validée.'});
    const id=requestId(owner._id,kind),now=new Date();
    // No request without durable admin audit; no free-text/PII in request metadata.
    const audited=await createAuditLog({adminId:req.user._id,action:'request_extra_verification_document',targetType:owner.role==='livreur'?'driver':'user',targetId:owner._id,details:'Demande explicite de justificatif complémentaire.',metadata:{kind,activityCountry,activityStatus}});
    if(!audited)return res.status(503).json({success:false,message:'Impossible de tracer la demande.'});
    // TTL provisioned before collecting any extra request. Existing file TTL remains unchanged.
    await VerificationExtraRequest.createIndexes();
    try{
      await VerificationExtraRequest.findOneAndUpdate({_id:id,$or:[{expiresAt:{$lte:now}},{revokedAt:{$ne:null}}],lockUntil:{$lte:now}},
        {$set:{user:owner._id,role:owner.role,kind,activityCountry,activityStatus,requestedBy:req.user._id,requestVersion:randomUUID(),expiresAt:expiryAfterDays(PENDING_RETENTION_DAYS),revokedAt:null,revokedBy:null,lockUntil:new Date(0),lockToken:''}}, {upsert:true,runValidators:true,new:true});
    }catch(error){if(error?.code===11000)return res.status(409).json({success:false,message:'Une demande active existe déjà.'});throw error;}
    return res.status(201).json({success:true,kind});
  }catch{console.error('VERIFICATION_EXTRA_REQUEST_FAILED');return res.status(503).json({success:false,message:'Demande temporairement indisponible.'});}
};

/** Admin lists only active supplementary requests for a single known partner. */
const listExtraRequests=async(req,res)=>{
  res.set('Cache-Control','no-store');
  try {
    if(req.user?.role!=='admin')return res.status(403).json({success:false,message:'Accès refusé.'});
    if(!extraRequestsEnabled())return res.status(503).json({success:false,message:'Demandes complémentaires non activées.'});
    const userId=req.params?.userId;
    if(typeof userId!=='string'||!/^[a-f0-9]{24}$/i.test(userId))return res.status(400).json({success:false,message:'Partenaire inconnu.'});
    const owner=await User.findById(userId).select('_id role');
    if(!owner||!['restaurant','livreur'].includes(owner.role))return res.status(404).json({success:false,message:'Partenaire inconnu.'});
    const now=new Date();
    const records=await VerificationExtraRequest.find({user:owner._id,role:owner.role,revokedAt:null,expiresAt:{$gt:now}})
      .select('user role kind activityCountry activityStatus expiresAt revokedAt requestVersion').limit(EXTRA_KINDS.length).lean();
    return res.json({success:true,items:records.filter(r=>activeExtraRequest(r,owner,r.kind,now)).map(({kind,activityCountry,activityStatus,expiresAt,requestVersion})=>({kind,activityCountry,activityStatus,expiresAt,requestVersion}))});
  }catch{console.error('VERIFICATION_EXTRA_LIST_FAILED');return res.status(503).json({success:false,message:'Liste indisponible.'});}
};

/** Revocation stops future uploads, never deletes or changes an existing document or review. */
const revokeExtraRequest=async(req,res)=>{
  res.set('Cache-Control','no-store');
  try {
    if(req.user?.role!=='admin')return res.status(403).json({success:false,message:'Accès refusé.'});
    if(!extraRequestsEnabled())return res.status(503).json({success:false,message:'Demandes complémentaires non activées.'});
    const {userId,kind,requestVersion,confirm}=req.body||{};
    if(typeof userId!=='string'||!/^[a-f0-9]{24}$/i.test(userId)||!EXTRA_KINDS.includes(kind)||typeof requestVersion!=='string'||!/^[a-f0-9-]{36}$/.test(requestVersion)||confirm!==true)return res.status(400).json({success:false,message:'Retrait non confirmé.'});
    const owner=await User.findById(userId).select('_id role');
    if(!owner||!['restaurant','livreur'].includes(owner.role))return res.status(404).json({success:false,message:'Partenaire inconnu.'});
    const now=new Date(),id=requestId(owner._id,kind);
    const existing=await VerificationExtraRequest.findById(id).lean();
    if(!activeExtraRequest(existing,owner,kind,now)||existing.requestVersion!==requestVersion)return res.status(409).json({success:false,message:'Aucune demande active.'});
    const audited=await createAuditLog({adminId:req.user._id,action:'revoke_extra_verification_request',targetType:owner.role==='livreur'?'driver':'user',targetId:owner._id,details:'Retrait explicite d’une demande; pièces existantes conservées.',metadata:{kind}});
    if(!audited)return res.status(503).json({success:false,message:'Impossible de tracer le retrait.'});
    // Never revoke an upload in progress. The original file/review is untouched.
    const revoked=await VerificationExtraRequest.findOneAndUpdate({_id:id,user:owner._id,role:owner.role,kind,requestVersion,revokedAt:null,expiresAt:{$gt:now},lockUntil:{$lte:now}},
      {$set:{revokedAt:now,revokedBy:req.user._id}},{new:true});
    if(!revoked)return res.status(409).json({success:false,message:'Demande modifiée ou envoi en cours. Réessaie après actualisation.'});
    return res.json({success:true,kind});
  }catch{console.error('VERIFICATION_EXTRA_REVOKE_FAILED');return res.status(503).json({success:false,message:'Retrait temporairement indisponible.'});}
};

module.exports = {
  createExtraRequest,
  listExtraRequests,
  revokeExtraRequest,
  getMyVerification,
  uploadMyDocument,
  deleteMyDocument,
  listDocuments,
  getDocumentFile,
  reviewDocument,
};
