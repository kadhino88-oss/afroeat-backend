'use strict';

const OrderMessage = require('../models/OrderMessage');
const {readCurrentOrder}=require('../utils/currentOrderAccess');
const currentChatOrder=req=>readCurrentOrder(req,q=>q.populate('restaurant','owner'));
const denied=res=>res.status(403).json({success:false,message:'Accès refusé.'});
const { sendPushToUser } = require('../utils/pushNotifications');
const { isChatOpen, cleanMessage, firstName, recipientsFor } = require('../utils/orderChat');

const ROLES = ['client', 'livreur', 'restaurant', 'admin'];

/** GET /api/orders/:id/messages — participants de la commande uniquement (canAccessOrder). */
const listOrderMessages = async (req, res) => {
  try {
    const current=await currentChatOrder(req);if(!current)return denied(res);
    const messages = await OrderMessage.find({ order: current._id })
      .sort({ createdAt: 1 })
      .limit(200)
      .select('sender senderRole senderName text createdAt')
      .lean();
    const fresh=await currentChatOrder(req);if(!fresh)return denied(res);
    return res.json({
      success: true,
      open: isChatOpen(fresh),
      me: String(req.user._id),
      messages,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Erreur serveur.' });
  }
};

/** POST /api/orders/:id/messages { text } */
const postOrderMessage = async (req, res) => {
  try {
    const current=await currentChatOrder(req);if(!current)return denied(res);
    if (!isChatOpen(current)) {
      return res.status(409).json({ success: false, code: 'CHAT_CLOSED', message: 'La discussion de cette commande est terminée.' });
    }
    const text = typeof req.body?.text==='string' ? cleanMessage(req.body.text) : '';
    if (!text) {
      return res.status(400).json({ success: false, code: 'EMPTY_MESSAGE', message: 'Le message est vide.' });
    }
    const role = ROLES.includes(req.user.role) ? req.user.role : 'client';
    const message = await OrderMessage.create({
      order: current._id,
      sender: req.user._id,
      senderRole: role,
      senderName: firstName(req.user.name),
      text,
    });

    const fresh=await currentChatOrder(req);
    const ref = String(current._id).slice(-6).toUpperCase();
    await Promise.allSettled(
      (fresh ? recipientsFor(fresh, req.user._id) : []).map((userId) =>
        sendPushToUser(userId, {
          title: `Message · commande #${ref}`,
          body: text.length > 120 ? `${text.slice(0, 117)}…` : text,
          data: { orderId: String(current._id), type: 'order_message' },
        })
      )
    );

    return res.status(201).json({ success: true, message });
  } catch (error) {
    console.error('Order chat error:', error.message);
    return res.status(500).json({ success: false, message: 'Erreur serveur.' });
  }
};

module.exports = { listOrderMessages, postOrderMessage };
