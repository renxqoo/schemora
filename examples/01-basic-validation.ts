import {
  s,
  flattenIssues,
  formatIssues,
  type InferIn,
  type InferOut,
} from "../src/index.ts";

const CreateUser = s
  .object({
    email: s.email({ message: "Please enter a valid email" }),
    name: s.string({ min: 1, max: 40 }).trim(),
    age: s.safeInt({ min: 0, max: 150 }).optional(),
    role: s.enum(["admin", "member", "guest"]).default("member"),
  })
  .strict();

type UserWire = InferIn<typeof CreateUser>;
type UserDomain = InferOut<typeof CreateUser>;

const okWire: UserWire = { email: "alice@example.org", name: "  Alice  " };
const ok = CreateUser.decode(okWire);
if (!ok.ok) throw new Error("Expected valid input");
const domainUser: UserDomain = ok.value;

console.log("Decoded user:", domainUser);
console.log("Domain type guard (is):", CreateUser.is(domainUser));

const bad = CreateUser.decode({ email: "not-an-email", name: "   ", extra: true });
if (!bad.ok) {
  console.log("Flattened errors:", flattenIssues(bad.issues).fieldErrors);
  console.log(
    "Formatted errors:",
    formatIssues(bad.issues, { unrecognized_key: () => "is not supported" }),
  );
}
