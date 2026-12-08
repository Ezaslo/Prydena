# Prydena

> Plateforme web de création de workspaces IA privés et temporaires, déployés dans un cluster Kubernetes et branchés sur une IA locale (Ollama).

Prydena est une application Node.js/Express + PostgreSQL : authentification par e-mail, MFA, rôles, tenants, groupes, quotas mensuels et suivi de consommation. Chaque session crée un workspace **OpenWebUI** isolé dans son propre namespace Kubernetes, détruit automatiquement à l'expiration.

## Architecture

```mermaid
flowchart LR
    U[Utilisateur] --> P[Prydena<br/>namespace prydena]
    P -->|API Kubernetes<br/>ServiceAccount| K[(Cluster)]
    K --> W[Namespace ws-&lt;id de session&gt;<br/>OpenWebUI]
    P -->|proxy :3002| W
    W -->|NetworkPolicy<br/>sortie limitée| O[Ollama<br/>PC GPU local]
    P --> DB[(PostgreSQL)]
```

- **Un namespace par workspace** : `ws-<uuid de session>`, contenant Secret, ResourceQuota, NetworkPolicy, Service et Deployment OpenWebUI durci.
- **Provisionnement direct** par l'API Kubernetes depuis le backend (`web/src/services/kubernetes.service.js`, sans dépendance, sans Terraform).
- **Destruction** = suppression du namespace (idempotente). Au démarrage, les namespaces sans session active sont supprimés (réconciliation).
- **Réseau** : entrée = uniquement le namespace de Prydena ; sortie = DNS du cluster + Ollama. Rien d'autre.
- **IA locale** : les pods joignent Ollama via `PRYDENA_OLLAMA_URL`. Pas de GPU dans les pods ; une seule carte partagée, donc petits modèles (`lfm3:1.7b` par défaut, modifiable par `PRYDENA_OLLAMA_MODEL`).
- **Stockage OpenWebUI éphémère** (`emptyDir`) : tout disparaît à la destruction.
- **Readiness** : pod OpenWebUI prêt **et** Ollama joignable avec le modèle attendu, dans une fenêtre de 15 minutes. Le TTL de 1/2/3 h ne démarre qu'à `ready`.

## Prérequis

- Un cluster Kubernetes dont le CNI **applique les NetworkPolicy** (Calico, Cilium…). Flannel seul ne le fait pas : sans cela, l'isolation réseau n'existe pas.
- PostgreSQL accessible depuis le cluster (`DATABASE_URL`).
- Un PC avec Ollama : `OLLAMA_HOST=0.0.0.0`, modèle téléchargé (`ollama pull lfm3:1.7b`), `OLLAMA_NUM_PARALLEL=3` pour 3 utilisateurs en parallèle, pare-feu limité aux nœuds du cluster. Licence de LFM3 : LFM Open License v1.0, à vérifier sur la fiche officielle avant un usage commercial.
- Node.js 24 pour le développement, Docker pour construire l'image.

## Déploiement dans le cluster

```bash
# 1. Image (registre, ou import dans chaque nœud)
docker build -t prydena:production -f Dockerfile ./web

# 2. Namespace, ServiceAccount, ClusterRole minimal
kubectl apply -f k8s/rbac.yaml

# 3. Configuration (copier .env.example vers .env et le remplir)
kubectl -n prydena create secret generic prydena-env --from-env-file=.env

# 4. Application (PVC, Deployment, Service)
kubectl apply -f k8s/prydena.yaml
```

Les migrations SQL (`web/src/database/migrations`, dont `014_kubernetes_workspaces.sql`) sont appliquées par l'application.

Premier test réel : créer un workspace, suivre `kubectl -n ws-<id> get pods`, vérifier le proxy OpenWebUI (WebSocket compris) et la destruction à l'expiration.

## Configuration

Voir [`.env.example`](.env.example). Points clés :

| Variable | Rôle |
|---|---|
| `DATABASE_URL`, `MFA_ENCRYPTION_KEY` | Obligatoires |
| `PRYDENA_OLLAMA_URL` | URL d'Ollama joignable depuis les pods |
| `PRYDENA_OLLAMA_CIDR` | Nécessaire si l'URL d'Ollama n'est pas une IP (sinon déduit : `IP/32`) |
| `PRYDENA_NAMESPACE` | Namespace de Prydena (seul autorisé en entrée des workspaces) |
| `PRYDENA_CLUSTER_DOMAIN` | `cluster.local` par défaut |
| `PRYDENA_OPENWEBUI_IMAGE`, `PRYDENA_WS_*` | Image et ressources de chaque workspace |
| `PRYDENA_KUBE_API_URL`, `PRYDENA_KUBE_TOKEN` | Hors cluster uniquement (développement) |

## Développement

```bash
cd web
npm ci
npm test      # tests unitaires (client Kubernetes testé contre un faux serveur d'API)
npm run check # vérification de syntaxe
```

Le client Kubernetes n'a été vérifié que contre un faux serveur d'API : il n'a pas encore tourné sur un vrai cluster.

## Limites connues

- Le `ClusterRole` peut créer des ressources dans n'importe quel namespace (RBAC ne sait pas restreindre à des namespaces dynamiques). À durcir par une politique d'admission limitée au préfixe `ws-` si besoin (voir `k8s/rbac.yaml`).
- Le proxy utilise l'URL interne `*.svc.<domaine du cluster>` (domaine par défaut `cluster.local`).
- Une session par propriétaire et quotas mensuels : conservés tels quels. `machine_flavor` vaut `k8s-openwebui` (facturation à adapter si besoin).

## Structure

```
.
├── Dockerfile
├── docker-compose.yaml        Développement local (PostgreSQL + application + Caddy)
├── k8s/                       rbac.yaml, prydena.yaml
└── web/
    ├── server.js              Routes /api/deploy, /api/destroy, proxy OpenWebUI, réconciliation
    ├── public/                Interface web
    ├── src/services/          kubernetes, auth, email, MFA, mots de passe, invitations
    ├── src/repositories/      Accès PostgreSQL
    ├── src/database/          Migrations SQL
    └── tests/
```

## Sécurité

Ne committez jamais `.env`, mots de passe, tokens ou clés MFA. Mettez HTTPS devant Express, limitez le pare-feu d'Ollama aux nœuds du cluster et surveillez `/health/live` et `/health/ready`.
