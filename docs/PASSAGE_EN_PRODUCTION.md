# Passage en production : liste de contrôle

Aujourd'hui la production est **volontairement verrouillée** (prise de commande, paiement par carte,
paiement à la livraison) : voir `utils/runtimeEnvironment.js`. Ce document liste ce qu'il faut valider
**avant** d'ouvrir. Rien ici ne s'ouvre tout seul : le verrou se lève par une décision explicite,
après les contrôles ci-dessous.

## 0. Déjà validé sur l'environnement de test (carte de test, aucun argent réel)

- Compte client, adresse, panier, devis serveur, création de commande.
- Paiement Stripe Checkout, retour sur le site, commande « Confirmée ».
- Parcours des statuts : restaurant (préparation), livreur (prise en charge, livraison), blocage de la
  livraison tant que le paiement n'est pas confirmé (`tests/orderLifecycle.test.js`).

- Compte restaurant et livreur par invitation (le partenaire choisit son mot de passe), vérification des livreurs par l'admin.
- Photos des plats, logo et couverture envoyés depuis l'appli (`POST /api/images`).
- Horaires d'ouverture hebdomadaires appliqués au devis et à la commande.
- Changement de mot de passe, gains du livreur dans la devise de la commande.
- Test de bout en bout automatique (`e2e-test-env`) : 25 contrôles, client / restaurant / livreur / admin.
- Recette Stripe en mode test automatique (workflow « Recette Stripe en mode TEST », `scripts/stripe-recette.js`, aucune carte réelle) :
  carte acceptée, confirmation rejouée, carte refusée (fonds insuffisants), remboursement total par l'admin (Stripe et commande alignés,
  second remboursement refusé), paiement après annulation (remboursé automatiquement), litige (commande signalée via le webhook de test).
  Rejeu d'un webhook signé (déduplication) : 200 puis « doublon », état inchangé. Dernier run : 9/9, aucune étape non vérifiée (run n°14).
  Cette recette a révélé et fait corriger un vrai défaut : un motif de remboursement en texte libre provoquait une erreur 500 (#185).

## 0 bis. E-mail (mot de passe oublié) : à configurer avant l'ouverture

Le parcours « Mot de passe oublié » est prêt mais **n'envoie rien tant qu'un service d'e-mail n'est pas configuré**
(sans configuration, l'API répond normalement et n'expose aucune erreur).

- [ ] Créer un compte [Resend](https://resend.com) (ou équivalent) et **vérifier le domaine d'envoi** (SPF / DKIM).
- [ ] Dans Vercel (projet API de production, variables « Sensitive ») : `RESEND_API_KEY` et `MAIL_FROM`
      (ex. `AfroEat <no-reply@votre-domaine>`).
- [ ] Définir `PUBLIC_WEB_URL` (adresse publique du site, utilisée dans le lien reçu par e-mail).
- [ ] Tester : demander une réinitialisation avec un compte de test et vérifier la réception.

## 0 ter. Données de la production

- [ ] Lancer « Importer les lieux OpenStreetMap » et « Importer les commerces africains saisis à la main » sur la base de production
      (l'environnement de test n'a pas ces lieux, c'est normal ; l'API répond une liste vide plutôt qu'une erreur).
- [ ] Inviter les vrais restaurants depuis l'écran admin « Candidatures partenaires » (« Approuver et inviter »).

## 1. Stripe (à faire par le titulaire du compte, dans le tableau de bord Stripe)

- [ ] Activer le compte Stripe en **mode live** (informations de l'entreprise, compte bancaire, pièce d'identité du représentant).
- [ ] Activer **Stripe Connect** (plateforme / marketplace) et choisir le type de comptes connectés.
- [ ] Définir le pays de la plateforme et les pays autorisés pour les versements
      (`STRIPE_PLATFORM_COUNTRY`, `STRIPE_CONNECT_COUNTRIES`, `STRIPE_CONNECT_CROSS_BORDER_COUNTRIES`).
- [ ] Vérifier que la Suisse (CHF) et la France (EUR) sont bien prises en charge pour vos comptes connectés.
- [ ] Créer le webhook live « Paiements » vers `<api>/api/payments/webhook`, avec les événements Stripe listés dans `docs/ENVIRONNEMENTS.md`, et stocker son secret dans `STRIPE_WEBHOOK_SECRET`.
- [ ] Créer le webhook live Connect vers `<api>/api/payments/webhook/connect`, événement `account.updated`, et stocker son secret séparément dans `STRIPE_CONNECT_WEBHOOK_SECRET`.
- [ ] Faire passer chaque restaurant et chaque livreur par l'inscription Stripe (vérification d'identité) avant son premier versement.
- [ ] Activer Apple Pay / Google Pay si voulu (identifiant marchand Apple `merchant.com.afroeat` à créer dans le compte Apple).

## 2. Répartition des paiements

- [x] Grille du pilote CH/FR définie : 15 % sur les plats avec livraison AFROEAT, 8 % si le commerce livre lui-même, 80 % des frais de livraison au livreur, 100 % des pourboires, et 2,5 % de commission AFROEAT pendant les 30 premiers jours. Aucun abonnement obligatoire.
- [ ] Vérifier dans Vercel `MARKETPLACE_RATES_JSON` : `CHF` et `EUR`, commission 1500 bps et part livreur 8000 bps. Voir `docs/GRILLE_TARIFAIRE_PILOTE.md`.
- [ ] Faire valider ces taux par votre comptable (TVA, facturation de la commission).
- [ ] Rejouer sur l'environnement de test avec `STRIPE_CONNECT_PAYOUTS_ENABLED=true` et des comptes connectés de test.

## 3. Juridique et conformité

- [ ] Relecture par un juriste de la politique de confidentialité et des conditions d'utilisation (`/legal/privacy`, `/legal/terms`).
- [ ] Mentions légales (identité de l'éditeur, adresse, contact) et adresse e-mail de contact (`EXPO_PUBLIC_CONTACT_EMAIL`).
- [ ] Conditions commerciales envoyées aux restaurants (commission, versements, délais).
- [ ] Alimentation : étiquetage des allergènes et règles d'hygiène côté restaurants partenaires.
- [ ] Statut des livreurs (indépendants ou salariés) et assurances selon le pays.

## 4. Sécurité et exploitation

- [ ] Nouveau `JWT_SECRET` de production (différent du test) et rotation planifiée.
- [ ] MongoDB Atlas : fermer l'accès `0.0.0.0/0`, sauvegardes activées, utilisateur dédié à la production.
- [ ] Variables de production dans Vercel uniquement (jamais dans le dépôt), clés live en « Sensitive ».
- [ ] Surveillance : alertes sur les erreurs 5xx et les échecs de paiement.
- [ ] Plan de retour arrière : savoir remettre le verrou (retirer la variable qui l'ouvre) en une minute.

## 5. Ouverture progressive

1. Un seul restaurant réel, quelques commandes réelles de faible montant, remboursement testé.
   Pour le tout premier test avec votre carte : bouton GitHub « Restaurant pilote (test réel) » (`scripts/pilot-restaurant.js`).
   La fiche « PILOTE — test réel BK Entreprise » (2 plats à 1 et 2) est masquée et ne prend aucune commande ;
   `open` la rend commandable le temps du test, `close` la masque, puis remboursement depuis l'administration.
2. Vérifier dans Stripe : paiement, commission, versement au restaurant, versement au livreur.
3. Seulement ensuite, ouvrir aux autres restaurants et aux clients.

> Le verrou lui-même (`isProductionLocked`) ne doit être modifié qu'après validation écrite des points 1 à 4,
> dans un changement de code relu, avec un test qui prouve que l'ouverture reste impossible sans les
> variables de configuration attendues.

## Ouverture du commerce réel

Les commandes et paiements par carte réels s'ouvrent avec la variable `AFROEAT_LIVE_COMMERCE=open` sur l'API officielle,
à condition que la clé Stripe soit réelle, que `STRIPE_WEBHOOK_SECRET` et `MARKETPLACE_RATES_JSON` soient renseignés.
Si un élément manque, tout reste verrouillé. Pour refermer : supprimer la variable puis redéployer.
Le paiement à la livraison reste désactivé en production réelle.

## Vérification d'identité des partenaires

Les livreurs envoient une pièce d'identité et leur autorisation de travail ; les commerçants une pièce
d'identité du responsable et un extrait du registre du commerce. L'administrateur les accepte ou les refuse.

- `DOCUMENT_ENCRYPTION_KEY` (64 caractères hexadécimaux) est obligatoire : sans elle, aucun document n'est accepté.
  Ne jamais la changer une fois des documents envoyés (ils deviendraient illisibles) et ne jamais la partager.
- Les fichiers sont chiffrés (AES-256-GCM), lus uniquement depuis l'administration, et chaque consultation est tracée.
- Effacement automatique : 90 jours sans décision, 30 jours après la décision. Seule la décision est conservée.

## Double authentification de l'administrateur

Optionnelle, à activer depuis l'administration : **Sécurité du compte → Activer la double authentification**.
Un code à 6 chiffres (Google Authenticator, Microsoft Authenticator, 1Password…) est alors demandé à chaque connexion.

- 8 codes de secours sont affichés **une seule fois** à l'activation : les conserver hors ligne (gestionnaire de mots de passe, papier).
- Le secret est chiffré avec `DOCUMENT_ENCRYPTION_KEY`. Perdre cette clé rend les secrets illisibles.
- Perte du téléphone : utiliser un code de secours (chacun ne sert qu'une fois), puis réactiver avec un nouvel appareil.
- Perte du téléphone **et** des codes : désactiver le champ `twoFactor.enabled` du compte directement en base (accès Atlas requis), puis se reconnecter et réactiver.
- 10 tentatives de code par 15 minutes et par adresse ; un code déjà utilisé est refusé (anti-rejeu).

## Annulations, remboursements et commandes sans suite

- Une commande payée par carte puis annulée est **remboursée automatiquement** (Stripe, opération idempotente). Un échec est
  conservé dans `refundError` de la commande : relancer le remboursement depuis le tableau de bord Stripe.
- Une commande payée que le restaurant n'accepte pas sous `ORDER_ACCEPT_TIMEOUT_MIN` minutes (15 par défaut) est annulée et remboursée.
  Un paiement non finalisé après `ORDER_UNPAID_TIMEOUT_MIN` minutes (60 par défaut) est annulé.
- Ces contrôles se déclenchent quand les applications consultent leurs listes de commandes (au plus une fois par minute) ;
  l'administrateur peut aussi les lancer : `POST /api/admin/ops/expire-stale-orders`.

## Données personnelles

- Suppression de compte depuis l'application (Profil → Confidentialité) : le compte est anonymisé, les pièces justificatives et le
  client Stripe sont supprimés, les commandes sont conservées sans identité (obligation comptable). Refusée tant qu'une commande est en cours.
- Export des données : `GET /api/users/me/export` (copie JSON du profil, des commandes et des demandes d'assistance).
- Page publique de suppression pour les boutiques d'applications : `/api/users/account-deletion`.
- Après un changement de mot de passe, toutes les sessions ouvertes auparavant sont refusées.

## Cartes et commerces africains

Les lieux proviennent d'OpenStreetMap, importés par le workflow « Importer les lieux OpenStreetMap » (régions Geofabrik).
Régions importées à ce jour : Suisse, Rhône-Alpes, Auvergne. Pour couvrir une autre zone, relancer le workflow avec la région voulue
(ex. `europe/france/ile-de-france`). OpenStreetMap n'indique pas l'origine des gérants : la détection repose sur le nom, la cuisine et
les plats ; un commerce non détecté peut s'inscrire lui-même (candidature partenaire) ou être ajouté par l'administration.
