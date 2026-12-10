import {
  campayEnabled, paymentEnvironment, readCampayRuntimeConfig, readInboxRuntimeConfig,
  runtimeDatabaseUrl, runtimeEnabled, runtimeSecret
} from "./worker/configuration.js";
import { Pool } from "pg";
import { createCampayRoutes } from "./api/campay-routes.js";
import { FAPSHI_REQUIRED_MIGRATIONS, createFapshiRoutes } from "./api/fapshi-routes.js";
import { CampayHostedClient } from "./providers/campay/client.js";
import { CampayHostedConnector } from "./providers/campay/connector.js";
import { FapshiHostedClient } from "./providers/fapshi/client.js";
import { FapshiHostedConnector } from "./providers/fapshi/connector.js";
import { FetchProviderHttpClient } from "./providers/http.js";
import { createServiceServer, type ServiceRouteHandler } from "./server.js";
import { PostgresMessageStore } from "./storage/postgres/durable-messages.js";
import { FapshiConfirmation } from "./storage/postgres/fapshi-confirmation.js";
import { HttpEntitlementClient } from "./subscription/entitlement-client.js";
import { PostgresPaymentLinkStore } from "./subscription/payment-link-store.js";
import { PaymentLinkService } from "./subscription/payment-links.js";

const port = Number.parseInt(process.env.PORT || "3000", 10);
const host = process.env.HOST || "0.0.0.0";

// Health-only unless explicitly enabled. Environment selects credentials and DB;
// no consumer request can choose or change the configured environment.
const apiEnabled = runtimeEnabled(process.env, "PAYMENT_API_ENABLED", "PAYMENT_SANDBOX_API_ENABLED");
const subscriptionEnabled = campayEnabled(process.env);
const CAMPAY_MIGRATION = "007_campay_payment_links";

const logEvent = (event: Record<string, unknown>) =>
  console.log(JSON.stringify({ level: "info", service: "payment-orchestrator", ...event }));

const handlers: ServiceRouteHandler[] = [];
let pool: Pool | undefined;
const sharedPool = () => {
  pool ??= new Pool({ connectionString: runtimeDatabaseUrl(process.env), max: 10 });
  return pool;
};

if (apiEnabled) {
  const config = readInboxRuntimeConfig(process.env);
  const { environment, projectId, merchantId, serviceName: expectedServiceName, apiuser, apikey } = config;
  const connector = new FapshiHostedConnector({
    client: new FapshiHostedClient({
      environment,
      httpClient: new FetchProviderHttpClient(),
      getCredentials: async () => ({ apiuser, apikey })
    }),
    projectId, merchantId, expectedServiceName
  });
  handlers.push(createFapshiRoutes({
    environment, pool: sharedPool(), projectId, merchantId, expectedServiceName,
    webhookSecret: runtimeSecret(process.env, "WEBHOOK_SECRET"),
    internalApiToken: runtimeSecret(process.env, "INTERNAL_TOKEN"),
    messageStore: new PostgresMessageStore(sharedPool()),
    confirmation: new FapshiConfirmation({
      environment, pool: sharedPool(), projectId, merchantId, expectedServiceName, connector
    }),
    requiredMigrations: subscriptionEnabled
      ? [...FAPSHI_REQUIRED_MIGRATIONS, CAMPAY_MIGRATION]
      : FAPSHI_REQUIRED_MIGRATIONS
  }));
}

if (subscriptionEnabled) {
  const config = readCampayRuntimeConfig(process.env);
  const { environment, projectId, merchantId } = config;
  const httpClient = new FetchProviderHttpClient();
  const credentials = config.credentials;
  const connector = new CampayHostedConnector({
    client: new CampayHostedClient({
      environment, httpClient, getCredentials: async () => credentials
    }),
    projectId, merchantId, description: "Eli subscription"
  });
  const service = new PaymentLinkService({
    environment, projectId, merchantId,
    store: new PostgresPaymentLinkStore(sharedPool(), environment),
    connector,
    entitlements: new HttpEntitlementClient({
      baseUrl: config.entitlementUrl, serviceToken: config.entitlementToken, httpClient
    }),
    redirectUrl: config.redirectUrl,
    allowedPlans: config.allowedPlans,
    planPricesXaf: config.planPricesXaf,
    log: logEvent
  });
  handlers.push(createCampayRoutes({
    environment, service,
    webhookKey: config.webhookKey,
    internalApiToken: runtimeSecret(process.env, "INTERNAL_TOKEN"),
    messageStore: new PostgresMessageStore(sharedPool()),
    log: logEvent
  }));
}

const routes: ServiceRouteHandler | undefined = handlers.length
  ? async (request, response) => {
      for (const handler of handlers) if (await handler(request, response)) return true;
      return false;
    }
  : undefined;

const server = createServiceServer({
  name: "payment-orchestrator",
  version: "0.1.0"
}, routes);

server.listen(port, host, () => {
  console.log(JSON.stringify({
    level: "info",
    event: "service.started",
    service: "payment-orchestrator",
    host,
    port,
    paymentApiEnabled: apiEnabled,
    subscriptionApiEnabled: subscriptionEnabled,
    paymentEnvironment: apiEnabled || subscriptionEnabled ? paymentEnvironment(process.env) : undefined
  }));
});
