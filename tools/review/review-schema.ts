import type {RequiredReviewObligation, ReviewObligationResult} from "./review-audit.ts";
import type {ReviewObligationType} from "./review-ledger.ts";
import schema from "./review.schema.json" with {type: "json"};

export const validStatusesByType: Record<ReviewObligationType, readonly ReviewObligationResult["status"][]> = {
  remediation: ["fixed", "incomplete", "regressed"],
  documentation: ["documented", "incomplete", "regressed"],
};

/** Each pass gets its own schema. A mixed pass must bind status choices to
 * finding IDs, since both kinds can refer to changes in the same file. */
export function reviewSchema(required: readonly RequiredReviewObligation[] = []): Record<string, unknown> {
  if (!required.length) return structuredClone(schema);

  const obligations = schema.properties.obligations;
  const item = obligations.items;
  const variants = [...new Set(required.map(entry => entry.type))].map(type => ({
    ...item,
    properties: {
      ...item.properties,
      findingId: {
        ...item.properties.findingId,
        enum: required.filter(entry => entry.type === type).map(entry => entry.findingId),
      },
      status: {enum: validStatusesByType[type]},
    },
  }));
  const items = variants.length === 1 ? variants[0] : {anyOf: variants};
  return structuredClone({...schema, properties: {...schema.properties, obligations: {...obligations, items}}});
}
