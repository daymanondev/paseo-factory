import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";

/**
 * The Product ingress lock (ADR 0085): serializes Product-level state
 * mutations, Product Supervisor mailbox drains, Extract-and-Absorb handoffs,
 * and `dispatch-deps.json` transitions per Product slug, in submission order.
 *
 * Lock hierarchy invariant: `withProductIngressLock` MUST ALWAYS sit strictly
 * outside `withProjectIngressLock`. Never acquire `withProductIngressLock`
 * while holding `withProjectIngressLock`.
 */
const productJobs = new Map<string, Promise<unknown>>();
const productIngressContext = new AsyncLocalStorage<{
  key: string;
  live: boolean;
}>();

export async function withProductIngressLock<T>(
  stateDir: string,
  productSlug: string,
  job: () => Promise<T>,
): Promise<T> {
  const key = join(stateDir, "products", productSlug);
  const context = productIngressContext.getStore();
  if (context?.key === key && context.live) return job();
  const previous = productJobs.get(key) ?? Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(async () => {
      const lease = { key, live: true };
      try {
        return await productIngressContext.run(lease, job);
      } finally {
        lease.live = false;
      }
    });
  productJobs.set(key, next);
  try {
    return await next;
  } finally {
    if (productJobs.get(key) === next) productJobs.delete(key);
  }
}
