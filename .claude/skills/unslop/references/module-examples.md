# Module examples

Before, every caller knows the draft rule, how to total an order, where the currency lives, which client to pass and that the email always goes out:

```ts
if (order.status !== 'DRAFT') {
  const total = order.lines.reduce((sum, line) => sum + line.price * line.quantity, 0)
  await sendInvoice({ prisma, order, total, currency: order.organization.currency, notify: true })
}
```

After, `sendInvoice` skips drafts, totals the lines, reads the currency and imports the Prisma client itself, and it always notifies, because every caller passed `notify: true`:

```ts
await sendInvoice(order)
```

Shallow shapes AI diffs leave behind:

- a function that only forwards to `openDialog`, a router navigate or a single emit: call it inline from the template or JSX. One that chains `.finally()`, confirms or does other work keeps its name;
- a service or repository whose methods each forward to one Prisma call, or a hook or composable around one `useQuery` that adds nothing;
- `prisma` threaded through signatures: import the repo's client at module scope. It stays a parameter on a route handler that receives it on its context, and as `tx` on any function a `$transaction` callback calls, so its writes stay in the transaction; tests use the repo's mock;
- an interface, factory or injected dependency in front of in-process code or the database, with one implementation. Import the implementation, and test through the real thing, the repo's test database or its mock. A port in front of a vendor or a service across the network, with a production adapter and a test adapter, is a real seam and stays.
