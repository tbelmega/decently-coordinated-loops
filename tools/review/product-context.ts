import {resolveProduct, type ProductContext} from "../description-graph.ts";
import type {ReviewContextDocument} from "./review-prompt.ts";

export function reviewProduct(
  docs: ReviewContextDocument[],
  repository: string,
  head: string,
  dataRepo?: string,
  published?: (content: string) => boolean,
): ProductContext {
  const spec = docs.find((doc) => doc.label === "spec");
  if (!spec) return {pages: [], omitted: false};
  return resolveProduct(spec, repository, {head, dataRepo, permit: published});
}

export type ProductEvidence = Omit<ProductContext["pages"][number], "content">[];

// Some reviewers take one argv string. Reserve space for the required prompt first.
export function appendProduct(
  prompt: string,
  product: ProductContext,
  record: ProductEvidence,
  portable = false,
  limit = 126 * 1024,
) {
  let omitted = product.omitted;
  for (const page of product.pages) {
    const {content, ...ref} = page;
    const path = portable ? "product-" + (record.length + 1) + ".md" : ref.path;
    const line = "\nPRODUCT_CONTEXT " + JSON.stringify({roles: ref.roles, path, content});
    if (Buffer.byteLength(prompt) + Buffer.byteLength(line) > limit) {
      omitted = true;
      continue;
    }
    prompt += line;
    record.push({...ref, path});
  }
  if (omitted) {
    console.error("Some optional product context was omitted.");
    const warning = "\nSome optional product context was omitted.";
    if (Buffer.byteLength(prompt + warning) <= limit) prompt += warning;
  }
  return prompt;
}
