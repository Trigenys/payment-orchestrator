import type { ProviderCapabilityProfile } from "../capabilities.js";

// Hosted payment-link collection only. Refunds, payouts, splits and marketplace
// accounts are not implemented and therefore not declared.
export const campayHostedCapabilityProfile: ProviderCapabilityProfile = {
  provider: "campay",
  rules: [
    { capability: "collect", environments: ["sandbox", "live"], countries: ["CM"], currencies: ["XAF"] },
    { capability: "mobile_money", environments: ["sandbox", "live"], countries: ["CM"], currencies: ["XAF"] }
  ]
};
