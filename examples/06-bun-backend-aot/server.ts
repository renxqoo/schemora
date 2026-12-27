import { flattenIssues } from "../../dist/errors/index.js";
import { asyncSchema } from "../../dist/async/index.js";
import { AvatarUpload, ListQuery, OrderBody, WebhookSignature } from "./schemas.ts";

// Attach async DB/business checks outside the compiled AOT decoder.
const reservedEmails = new Set(["taken@example.org"]);
const CheckedOrder = asyncSchema(OrderBody).refine(
  async (order) => !reservedEmails.has(order.email),
  { message: "Email already reserved", path: ["email"] },
);

// Standard Web Fetch handler — drops straight into `Bun.serve({ fetch })` or
// Hono route handlers (`app.post("/orders", async (c) => ...)`).
export async function handleRequest(req: Request): Promise<Response> {
  const url = new URL(req.url);

  if (req.method === "GET" && url.pathname === "/orders") {
    const query = ListQuery.decode(Object.fromEntries(url.searchParams.entries()));
    if (!query.ok) return Response.json(flattenIssues(query.issues), { status: 422 });
    return Response.json({ mode: ListQuery.mode, query: query.value });
  }

  if (req.method === "POST" && url.pathname === "/orders") {
    const res = await CheckedOrder.decode(await req.json());
    if (!res.ok) return Response.json(flattenIssues(res.issues), { status: 422 });
    return new Response(OrderBody.stringify(res.value), {
      status: 201,
      headers: { "content-type": "application/json" },
    });
  }

  if (req.method === "POST" && url.pathname === "/avatars") {
    const form = await req.formData();
    const res = AvatarUpload.decode({
      userId: form.get("userId"),
      avatar: form.get("avatar"),
    });
    if (!res.ok) return Response.json(flattenIssues(res.issues), { status: 422 });
    return Response.json({
      mode: AvatarUpload.mode,
      userId: res.value.userId,
      name: res.value.avatar.name,
      size: res.value.avatar.size,
      type: res.value.avatar.type,
    });
  }

  return new Response("Not Found", { status: 404 });
}

// Self-test entrypoint when executed as a standalone compiled binary.
const orderId = "550e8400-e29b-41d4-a716-446655440000";
const okQuery = await handleRequest(new Request("http://local/orders?page=2&limit=10"));
const okOrder = await handleRequest(
  new Request("http://local/orders", {
    method: "POST",
    body: JSON.stringify({ orderId, email: "alice@example.org", qty: "3" }),
  }),
);
const badOrder = await handleRequest(
  new Request("http://local/orders", {
    method: "POST",
    body: JSON.stringify({ orderId, email: "taken@example.org", qty: "3" }),
  }),
);

const okForm = new FormData();
okForm.set("userId", orderId);
okForm.set("avatar", new File([new Uint8Array([137, 80, 78, 71])], "pic.png", { type: "image/png" }));
const okUpload = await handleRequest(
  new Request("http://local/avatars", { method: "POST", body: okForm }),
);

const badForm = new FormData();
badForm.set("userId", orderId);
badForm.set("avatar", new File(["hello"], "note.txt", { type: "text/plain" }));
const badUpload = await handleRequest(
  new Request("http://local/avatars", { method: "POST", body: badForm }),
);

console.log("Modes:", {
  order: OrderBody.mode,
  query: ListQuery.mode,
  upload: AvatarUpload.mode,
  signature: WebhookSignature.mode,
});
console.log("GET /orders:", okQuery.status, await okQuery.json());
console.log("POST /orders (ok):", okOrder.status, await okOrder.json());
console.log("POST /orders (async reject):", badOrder.status, await badOrder.json());
console.log("POST /avatars (ok):", okUpload.status, await okUpload.json());
console.log("POST /avatars (bad mime):", badUpload.status, await badUpload.json());
console.log("Webhook 32-byte sig valid:", WebhookSignature.is(new Uint8Array(32)));
