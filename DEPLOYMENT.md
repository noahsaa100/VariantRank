# Production deployment

VariantRank runs as three Docker Compose services:

- `client`: built React/Vite app served by nginx on `127.0.0.1:3003`
- `server`: Node API with Chromium/Playwright and automatic Prisma migrations
- `postgres`: private PostgreSQL database with a persistent Docker volume

The public domain should terminate HTTPS in the host's existing reverse proxy and forward to `http://127.0.0.1:3003`.

## First deployment

From `/opt/VariantRank` on the host:

```sh
git pull --ff-only origin cake
cp .env.production.example .env
openssl rand -hex 32
```

Put the generated value in `.env` as `POSTGRES_PASSWORD`. Also set:

- `CORS_ORIGIN` to the final public HTTPS origin, without a trailing slash
- `ANTHROPIC_API_KEY` to the production API key
- `AI_ASSIST_ENABLED=true` when AI-assisted analysis is required

Create the HTTP Basic Authentication credentials before starting the client:

```sh
sudo apt-get install -y apache2-utils
htpasswd -c .htpasswd USERNAME
```

The password file is mounted into nginx and deliberately excluded from Git.

Then validate and start the stack:

```sh
docker compose config
docker compose build
docker compose up -d
docker compose ps
curl --fail http://127.0.0.1:3003/api/health
```

Do not commit `.env`. The database port is intentionally not exposed publicly.

## Updating

```sh
cd /opt/VariantRank
git pull --ff-only origin cake
docker compose build
docker compose up -d
docker compose ps
```

Compose preserves PostgreSQL data in the `postgres_data` volume. The API applies committed Prisma migrations before it starts.

The first deployment creates a fresh database. Upload and activate the preferred best-practice file through VariantRank after the application is live. It will be shared by all users and retained in the PostgreSQL Docker volume across deployments and restarts.

## Logs and checks

```sh
docker compose ps
docker compose logs --tail=200 server
docker compose logs --tail=100 client
docker compose logs --tail=100 postgres
```

