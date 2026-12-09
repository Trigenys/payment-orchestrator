import type { ProviderEnvironment } from "../capabilities.js";

/** Deliberately no arbitrary base URL: credentials only go to the selected PSP. */
const endpoints = {
  sandbox: "https://demo.campay.net",
  live: "https://www.campay.net"
} as const;

export function parseCampayEnvironment(value: unknown): ProviderEnvironment {
  if (value !== "sandbox" && value !== "live") {
    throw new Error("CamPay environment must be sandbox or live.");
  }
  return value;
}

export function campayBaseUrl(environment: ProviderEnvironment): string {
  return endpoints[parseCampayEnvironment(environment)];
}
