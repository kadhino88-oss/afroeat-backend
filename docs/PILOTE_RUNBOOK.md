# Pilote réel : guide d'exploitation

Ce guide dit **quoi regarder, quoi faire et comment refermer** pendant le pilote (un ou quelques restaurants, montants réels faibles).
Il complète `docs/PASSAGE_EN_PRODUCTION.md` (ce qu'il faut valider avant d'ouvrir) et `docs/RECETTE_STRIPE_TEST.md` (la recette en mode test).

## 1. Refermer en une minute (retour arrière)

1. Vercel → projet **afroeat-api-staging** (l'API réelle) → Settings → Environment Variables.
2. **Supprimer** la variable `AFROEAT_LIVE_COMMERCE` puis **redéployer**. Les commandes et paiements réels sont de nouveau verrouillés.
3. Pour ne masquer qu'un restaurant : écran admin → le rendre invisible. Une fiche masquée n'apparaît plus et ne prend plus de commande.

## 2. Alertes e-mail (à configurer une fois)

Les anomalies de paiement graves envoient un e-mail à `ALERT_EMAIL` (sinon `PARTNER_NOTIFY_EMAIL`). Il faut aussi `RESEND_API_KEY` et `MAIL_FROM`
(voir `docs/PASSAGE_EN_PRODUCTION.md`, § 0 bis). Sans ces variables, **rien n'est envoyé** : les anomalies restent alors seulement dans les journaux Vercel.
L'e-mail ne contient aucune donnée personnelle : un type d'anomalie, l'identifiant de commande, l'identifiant Stripe et l'action à faire.

| E-mail reçu | Ce que ça veut dire | Que faire |
|---|---|---|
| Litige Stripe ouvert | Un client conteste un paiement | Répondre dans Stripe (Paiements → Litiges) avec des preuves **avant l'échéance** indiquée |
| Litige Stripe PERDU | Stripe reprend le montant | Vérifier la commande ; rien d'autre si les versements Connect sont désactivés |
| Doublon de paiement NON remboursé | Un client a payé deux fois, le remboursement automatique a échoué | Rembourser le paiement indiqué depuis Stripe (Paiements → ouvrir l'identifiant → Rembourser) |
| Remboursement d'un paiement tardif NON effectué | Paiement reçu après l'annulation de la commande, remboursement automatique échoué | Idem : rembourser depuis Stripe |
| Remboursement Stripe en échec | Stripe a signalé l'échec d'un remboursement | Vérifier le remboursement dans Stripe et le relancer |

## 3. Chaque jour pendant le pilote (5 minutes)

- Stripe (mode **live**) → Paiements : tout paiement réussi correspond à une commande « Confirmée » ou plus avancée ; aucun paiement sans commande.
- Stripe → Développeurs → Webhooks : aucune livraison en échec sur le point `…/api/payments/webhook`.
- Administration AfroEat : aucune commande restée « En attente » avec un paiement réussi ; aucune commande « réconciliation requise » inexpliquée.
- Si le rapprochement quotidien est configuré : le dernier rapport du ledger est « ok » (sinon l'e-mail d'écarts a dû arriver).

## 4. Incidents fréquents

- **Client débité sans commande** : chercher le paiement dans Stripe ; s'il n'y a pas de commande « Payé » correspondante, rembourser depuis Stripe et prévenir le client.
- **Client débité deux fois** : le doublon est remboursé automatiquement ; vérifier dans Stripe qu'un remboursement « duplicate » existe, sinon le faire à la main.
- **Restaurant qui n'accepte pas** : au bout de `ORDER_ACCEPT_TIMEOUT_MIN` minutes (15 par défaut) la commande est annulée et remboursée automatiquement.
- **Remboursement demandé par le client** : écran admin de la commande → Rembourser (un motif libre est accepté, il est conservé en note).

## 5. Ce que le pilote ne fait pas encore

- Aucun versement automatique aux restaurants ni aux livreurs tant que `STRIPE_CONNECT_PAYOUTS_ENABLED=false` : l'argent reste sur le compte Stripe de la plateforme.
- Pas de surveillance automatique des erreurs 5xx : regarder les journaux Vercel de l'API en cas de doute.
- Le ledger est un outil de contrôle, pas une comptabilité (voir le README, « Known gaps before production »).
