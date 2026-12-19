# Audit de sécurité Simix

**État au 19 décembre 2026 : partiellement remédié.** L’audit n’est pas une certification de sécurité. La validation par schéma doit encore être étendue aux routes restantes et le rôle Supabase runtime doit être provisionné avant sa vérification en production.

## Résultats de l’audit

### SQL et accès aux données

- La revue des requêtes SQL du backend n’a pas trouvé de concaténation directe de valeurs utilisateur dans une instruction SQL, de `sql.raw` avec entrée utilisateur, ni de nom de colonne ou de direction de tri contrôlé par l’utilisateur.
- Les requêtes Drizzle utilisent des paramètres liés, y compris les expressions `sql` taguées. Les appels SQL directs examinés sont statiques ou utilisent des placeholders.
- Les pages et opérations de compte examinées limitent les requêtes aux identifiants de l’utilisateur authentifié. Les lectures et modifications de notifications sont maintenant limitées aux notifications de cet utilisateur ou aux notifications globales. Le support vérifie la propriété de conversation.
- Les erreurs PostgreSQL/Drizzle sont masquées dans les réponses HTTP; les détails restent dans les journaux serveur.

### XSS et autres injections

- Aucun `innerHTML`, `dangerouslySetInnerHTML`, `insertAdjacentHTML` ni `document.write` n’est présent dans le code Simix web/API audité.
- Les styles de graphique sont rendus par React comme texte; le composant d’icône remplace son contenu par une API DOM sûre.
- La recherche n’a pas trouvé d’exécution de contenu utilisateur comme code ni de commande shell construite avec une entrée utilisateur dans le code applicatif examiné.
- Le frontend utilise l’échappement React standard. Les données HTML utilisateur ne sont pas prévues comme format d’affichage.

### Compte PostgreSQL

- La vérification en lecture seule a identifié `postgres` comme rôle utilisé par l’application. Il n’est pas superutilisateur, mais possède les attributs création de bases, création de rôles, réplication et contournement RLS, ainsi que le droit de création dans `public`.
- 53 tables publiques ont RLS activé et aucune politique. Supprimer `BYPASSRLS` sans politiques ferait échouer les accès légitimes.
- Le rôle `simix_app` est préparé avec `BYPASSRLS`, sans superutilisateur, création de bases/rôles, réplication ni création de schéma. Le code sépare maintenant la connexion applicative (`APP_DATABASE_URL`) de la connexion propriétaire réservée aux migrations (`DATABASE_URL` ou `SUPABASE_DATABASE_URL`).
- **Aucune modification de production n’a été exécutée.** Le script `scripts/sql/provision-simix-runtime-role.sql` doit être lancé dans le SQL Editor Supabase par le propriétaire; le mot de passe placeholder doit être remplacé localement et ne jamais être enregistré dans le dépôt.

## Corrections appliquées

- Ajout d’un contrôle structurel global des requêtes API : limite de longueur d’URL et de segments de chemin, chaînes et collections bornées, profondeur/volume maximal, valeurs non finies et clés de prototype interdites. Les apostrophes, accents et caractères spéciaux légitimes restent acceptés.
- Ajout de schémas Zod stricts pour l’inscription, la connexion, les mots de passe, le profil, les OTP/2FA, les dépôts, les demandes de numéros, les filtres de pays/services, les téléversements, le chat support, les abonnements push, le routage des paiements et plusieurs routes d’administration.
- Mise à jour du contrat OpenAPI et régénération des contrats Zod/client pour refléter les limites et les champs réellement utilisés.
- Ajout d’un provisioning SQL reproductible et séparation des connexions migration/runtime.

## Couverture restante

Le dépôt contient environ 286 routes dans 35 fichiers. Le contrôle structurel global couvre toutes les routes montées sous `/api`, mais les schémas stricts et formats/longueurs propres à chaque champ ne couvrent pas encore toutes les routes, notamment plusieurs endpoints d’administration, exports, filtres et identifiants de chemin. Les contrôles manuels existants restent en place; l’audit ne prétend pas qu’ils remplacent les schémas manquants.

Les tests exécutés n’incluent pas de requête d’injection sur la base Supabase partagée, de test de mutation des données d’un autre utilisateur en production, ni de paiement réel. Les essais d’attaque sur la base de production ont été évités.

## Vérifications réellement exécutées

- API : 166 tests, tous réussis.
- Contrats API/OpenAPI : 7 tests, tous réussis.
- TypeScript : API serveur et Simix frontend réussis.
- Build complet : réussi. Vite affiche des avertissements existants de sourcemap/commentaires et de taille de bundle; aucun n’a interrompu le build.
- Analyses : audit des dépendances, SAST et HoundDog — zéro vulnérabilité signalée; le SAST n’était pas incomplet.
- Démarrage Replit : réussi sur le port 5000. L’aperçu continue d’utiliser sa connexion actuelle et n’a pas validé le nouveau rôle Supabase.
