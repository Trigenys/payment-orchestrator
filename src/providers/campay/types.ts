/** Either a permanent access token (APP KEYS) or the application username/password. */
export type CampayCredentials =
  | { readonly token: string }
  | { readonly username: string; readonly password: string };

export interface CampayTokenResponse {
  readonly token?: string;
  readonly expires_in?: number;
}

export interface CampayPaymentLinkResponse {
  readonly link?: string;
  readonly reference?: string;
}

export type CampayProviderStatus = "PENDING" | "SUCCESSFUL" | "FAILED";

export interface CampayTransactionResponse {
  readonly status?: CampayProviderStatus | string;
  readonly reference?: string;
  readonly external_reference?: string;
  readonly amount?: number | string;
  readonly currency?: string;
  readonly operator?: string;
  readonly code?: string;
  readonly operator_reference?: string;
}
