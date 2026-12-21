# Instrumenter une application pour le banc

Le banc rattache à chaque pas les traces OpenTelemetry que l'application lui envoie. Une trace lisible montre, sous le
span serveur de la requête, les requêtes SQL, les appels sortants et les erreurs. Ce guide dit comment l'obtenir ; le
contrat (`traces.*` de `bench/contract.json`) est décrit dans [Configuration d'un projet](configuration.md).

## Principe : l'implémentation OpenTelemetry du runtime

Une application emploie le SDK OpenTelemetry de son langage et les bibliothèques d'instrumentation de ses frameworks,
pas des spans écrits à la main. L'instrumentation officielle produit les noms et attributs des conventions sémantiques,
porte la propagation du contexte et suit les versions des frameworks.

Un span écrit à la main ne se justifie qu'à une frontière qu'aucune bibliothèque ne couvre : une liaison de plateforme
(base D1 de Cloudflare servie par `node:sqlite` dans le serveur du banc, par exemple), un bouchon de service tiers, une
étape métier qui mérite son nom. Il s'écrit avec l'API (`tracer.startActiveSpan`) et les attributs des conventions, sous
le contexte actif, jamais en assemblant du JSON OTLP.

## Paquets de référence par runtime

| Runtime | Paquets | Tracé sans code applicatif |
| --- | --- | --- |
| Node.js | `@opentelemetry/sdk-node` ou `@opentelemetry/sdk-trace-node`, `@opentelemetry/exporter-trace-otlp-http` ; instrumentations `@opentelemetry/instrumentation-http`, `-undici` (fetch natif), `-express`, `-fastify`, `-pg`, `-mysql2`, `-ioredis`, `-kafkajs`… ou le méta-paquet `@opentelemetry/auto-instrumentations-node` | serveur HTTP, clients HTTP (`http`, fetch natif), base de données, files ; la route (`http.route`) vient de l'instrumentation du framework |
| Navigateur | `@opentelemetry/sdk-trace-web`, `@opentelemetry/instrumentation-fetch`, `-xml-http-request`, `-document-load`, `-user-interaction`, ou `@opentelemetry/auto-instrumentations-web` | chargement de la page, requêtes `fetch` et XHR (avec `traceparent` vers les origines autorisées par `propagateTraceHeaderCorsUrls`) |
| Java, Kotlin (JVM) | agent `opentelemetry-javaagent.jar` (`-javaagent:…`, ou `JAVA_TOOL_OPTIONS`) | servlets, Spring MVC/WebFlux avec route, clients HTTP, JDBC, Kafka, JMS, exécuteurs et coroutines Kotlin |
| Python | `opentelemetry-distro`, `opentelemetry-exporter-otlp`, puis `opentelemetry-bootstrap -a install` ; lancement par `opentelemetry-instrument` | Django, Flask, FastAPI, `requests`, `httpx`, psycopg, SQLAlchemy, Celery… selon les paquets installés |
| Go | `go.opentelemetry.io/otel` et le SDK ; `go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp` ; pour `database/sql`, `github.com/XSAM/otelsql` (hors contrib) ; sans code : OBI (eBPF) ou l'instrumentation à la compilation | ce que l'on enveloppe : `otelhttp.NewHandler` côté serveur, `otelhttp.NewTransport` côté client |
| .NET | `OpenTelemetry.Extensions.Hosting`, `OpenTelemetry.Instrumentation.AspNetCore`, `OpenTelemetry.Instrumentation.Http`, `OpenTelemetry.Instrumentation.SqlClient` ou `.EntityFrameworkCore`, `OpenTelemetry.Exporter.OpenTelemetryProtocol` ; sans code : `otel-dotnet-auto-install.sh` | ASP.NET Core avec route, `HttpClient`, SQL Server, Entity Framework |
| Cloudflare Workers | traçage automatique du runtime (`observability.traces.enabled` dans la configuration Wrangler, en bêta) ; export vers une destination OTLP/HTTP JSON du compte | gestionnaire `fetch`, `fetch` sortants, D1 (`d1_all`, `d1_run`… avec `db.query.text`), KV, R2, Durable Objects |
| Dart, Flutter | aucun SDK officiel à ce jour ; paquets communautaires (`dartastic_opentelemetry`, en cours de don au projet) | selon le paquet |

L'état de chaque implémentation se lit sur <https://opentelemetry.io/docs/languages/> et les bibliothèques disponibles
dans le registre <https://opentelemetry.io/ecosystem/registry/>.

Node en module ESM : les instrumentations de paquets importés par `import` demandent le crochet
`--experimental-loader=@opentelemetry/instrumentation/hook.mjs` et un fichier de démarrage chargé par `--import` avant
l'application.

Une application Cloudflare exécutée sous Node pour le banc (Pages Functions ou Worker servis par un serveur local)
garde son code sans dépendance OpenTelemetry : le serveur du banc porte le SDK Node, instrumente le serveur HTTP et les
`fetch` sortants, et enveloppe les liaisons qu'il fournit (`DB`, Durable Objects) comme le ferait le runtime Cloudflare.

## Attributs exploités par le banc

| Attribut | Rôle dans le banc |
| --- | --- |
| `service.name` (ressource) | rattache le span à son service ; un nom par service, égal à `traces.serviceName` du contrat |
| `http.route` | modèle de route (`/api/apps/:slug/state`), pas le chemin concret ; regroupe les pas qui passent par le même gestionnaire |
| `http.request.method`, `url.path`, `http.response.status_code` | libellé et issue de la requête |
| `db.system.name`, `db.operation.name`, `db.collection.name`, `db.query.text` | requête SQL ; `db.query.text` est le texte paramétré (`WHERE id = ?`), jamais les valeurs des paramètres |
| `code.function.name`, `code.file.path`, `code.line.number` | relie un span au code source (gestionnaire, outil appelé) ; `code.file.path` relatif à la racine du projet, comme les `sources` du contrat, ou absolu ; les anciens `code.function` et `code.namespace` restent lus |
| événement `exception` (`exception.type`, `exception.message`, `exception.stacktrace`) et statut `ERROR` | erreur attachée au span où elle s'est produite (`span.recordException(err)` puis `span.setStatus({ code: ERROR })`) ; le message du statut est gardé aussi |
| attributs de ressource (`service.version`, hôte…) | gardés avec le span |

Les valeurs des paramètres SQL, les en-têtes d'authentification, les jetons et les corps de requête ne vont pas dans les
attributs.

## Propagation du contexte

- Entre le banc et l'application : le banc envoie `traceparent` (W3C Trace Context) à `baseUrl` et aux origines de
  `traces.origins`. Le serveur l'extrait (fait par l'instrumentation HTTP) ; son span serveur devient l'enfant du pas.
- Entre services : chaque appel sortant porte `traceparent` (instrumentations HTTP clientes) ; chaque service exporte
  sous son propre `service.name` vers le même `OTLP_TRACES_ENDPOINT`.
- Dans les tâches différées (`waitUntil`, file, minuterie, tâche de fond) : le contexte se capture au moment où la tâche
  est créée (`context.active()`) et se restaure à son exécution (`context.with(ctx, fn)`), ou passe par le message de la
  file (propagateur `inject` / `extract`). Une tâche qui s'exécute après la fin de la requête ouvre un span relié
  (lien ou enfant) au span de la requête ; elle s'exporte quand elle se termine.
- Lien OTLP (`links` du span) : un span dont un lien vise la trace d'un pas est gardé même dans une trace neuve, et sa
  trace devient suivie à son tour. `ctb run <rejeu> --trace` le range sous ce pas, dans la branche « après la réponse »,
  avec ses enfants et son délai.
- Spans tardifs : après la fin d'un pas, le banc reçoit encore `traces.lateMs` (30 s par défaut) les spans de sa trace et
  des traces liées, sans retarder le pas suivant ni la clôture du rejeu ; au-delà, ils sont refusés.

## Export vers le banc

Le banc fournit l'adresse de réception à l'application gérée par `OTLP_TRACES_ENDPOINT` ; le contrat la transmet sous
le nom standard :

```json
"env": {
  "OTEL_SERVICE_NAME": "mon-service",
  "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "${OTLP_TRACES_ENDPOINT}",
  "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL": "http/protobuf"
}
```

Le banc reçoit OTLP/HTTP en JSON et en protobuf ; OTLP/gRPC n'est pas reçu. Les SDK lisent ces variables d'environnement
sans code. Un exportateur par lot (`BatchSpanProcessor`) convient ; en local, un délai d'export court
(`OTEL_BSP_SCHEDULE_DELAY=200`) fait arriver les spans pendant le pas.
