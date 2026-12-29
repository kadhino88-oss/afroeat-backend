# Grille AFROEAT — pilote Suisse et France

Grille unique pour les premiers marchés autorisés (`CH` / CHF et `FR` / EUR). Ce n'est pas un tarif mondial : les frais, règles locales et devises doivent être validés avant d'ouvrir un autre pays.

| Partenaire / mode de livraison | Commission AFROEAT | Part de livraison | Autres conditions |
|---|---:|---:|---|
| Restaurant livré par AFROEAT | 15 % du sous-total des plats et produits | 80 % des frais de livraison reviennent au livreur | 100 % des pourboires reviennent au livreur |
| Restaurant qui livre lui-même | 8 % du sous-total des plats et produits | Le restaurant conserve ses frais de livraison | Le versement du commerce dépend de son onboarding Stripe Connect |
| Nouveau restaurant | 2,5 % de commission AFROEAT pendant les 30 jours suivant sa première activation commerciale effective (horodatée en UTC par le serveur de données; une fermeture ou réouverture ne remet pas le compteur à zéro) | Selon le mode de livraison ci-dessus | Après 30 jours, le taux du mode de livraison s'applique |
| Livreur | Aucun abonnement ni frais d'accès récurrent | 80 % des frais de livraison, au minimum CHF 4 ou EUR 3,50 quand AFROEAT livre, plafonné aux frais encaissés | 100 % des pourboires |

Les commissions sont calculées sur le sous-total des produits, hors frais de livraison et pourboires. Les frais de traitement Stripe, remboursements, litiges, taxes et autres coûts ne sont pas inclus dans ces pourcentages et dépendent du pays, du compte Stripe et du moyen de paiement. Ne pas présenter la commission de lancement de 2,5 % comme un frais Stripe.

## Abonnements

Aucun abonnement restaurant ou livreur n'est obligatoire au lancement. La recherche de prix publiés par Uber Eats, DoorDash, Deliveroo et Just Eat montre des modèles qui varient par pays : commissions par commande dans plusieurs marchés, et forfait hebdomadaire Uber dans certains marchés lorsqu'il comprend du matériel ou des services. Le pilote AFROEAT reste donc sans coût fixe d'accès. Un forfait facultatif ne sera pertinent qu'après avoir défini et livré des services distincts (par exemple matériel, visibilité ou accompagnement) et validé un prix local.

## Variables de production

Pour le pilote CH/FR, Vercel Production doit conserver :

```json
{"CHF":{"commissionBps":1500,"courierPayoutBps":8000},"EUR":{"commissionBps":1500,"courierPayoutBps":8000}}
```

Le tarif de 8 % et l'offre de lancement sont appliqués par `utils/partnerOffer.js`. Les pays autorisés restent limités aux réglages Connect Production ; cette grille ne rend pas AFROEAT disponible dans d'autres pays.
