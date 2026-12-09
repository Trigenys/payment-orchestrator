import type { PaymentStatus } from "../../domain/models.js";

/**
 * FAILED is not terminal for a hosted payment link: the payer may retry on the
 * same link. Only SUCCESSFUL has a financial effect.
 */
export function mapCampayStatus(status: string): PaymentStatus {
  switch (status) {
    case "PENDING":
    case "FAILED":
      return "pending";
    case "SUCCESSFUL":
      return "succeeded";
    default:
      throw new Error("Unsupported CamPay status.");
  }
}
