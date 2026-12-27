import { s } from "../../dist/index.js";

// Keep compiled schemas in a pure, side-effect-free module so `schemoraBunPlugin`
// can evaluate and replace every `s.compile(...)` call at build time.

export const OrderBody = s.compile(
  s.object({
    orderId: s.uuid(),
    email: s.email(),
    qty: s.codec.intString({ min: 1, max: 100 }),
  }),
  { methods: ["decode", "stringify"], strictAot: true },
);

export const ListQuery = s.compile(
  s.object({
    page: s.codec.intString({ min: 1 }).default(1),
    limit: s.codec.intString({ min: 1, max: 50 }).default(20),
  }),
  { methods: ["decode"], strictAot: true },
);

export const AvatarUpload = s.compile(
  s.object({
    userId: s.uuid(),
    avatar: s.file({
      minSize: 1,
      maxSize: 5 * 1024 * 1024,
      mime: ["image/png", "image/jpeg", "image/webp"],
    }),
  }),
  { methods: ["decode"], strictAot: true },
);

export const WebhookSignature = s.compile(s.uint8Array({ length: 32 }), {
  methods: ["is", "decode"],
  strictAot: true,
});
