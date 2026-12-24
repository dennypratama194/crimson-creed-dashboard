// @vitest-environment node
/**
 * Sign-in reads the member's status right after the password is accepted. That
 * read can fail on its own — an outage, or PostgREST refusing a token it thinks
 * was "issued at future" — and a failed read is not an inactive account.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { signIn } from "@/lib/auth/actions";
import { IDLE_FORM_STATE } from "@/lib/forms";

const mocks = vi.hoisted(() => ({
  signInWithPassword: vi.fn(),
  signOut: vi.fn(),
  readStatus: vi.fn(),
  rateLimitClear: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ set: () => undefined }),
  headers: async () => new Headers(),
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`REDIRECT ${path}`);
  },
}));
vi.mock("@/lib/auth/session", () => ({ getUser: async () => null }));
vi.mock("@/lib/rate-limit", () => ({
  rateLimitHit: async () => 0,
  rateLimitClear: mocks.rateLimitClear,
  retryAfterMessage: (prefix: string) => prefix,
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: {
      signInWithPassword: mocks.signInWithPassword,
      signOut: mocks.signOut,
    },
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: mocks.readStatus }) }),
    }),
  }),
}));

const INACTIVE = "This account is inactive. Contact a Super Admin.";

function credentials(extra: Record<string, string> = {}) {
  const form = new FormData();
  form.set("username", "crew_one");
  form.set("password", "correct-horse");
  for (const [key, value] of Object.entries(extra)) form.set(key, value);
  return form;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.signInWithPassword.mockResolvedValue({
    data: { user: { id: "user-1" } },
    error: null,
  });
});

describe("signIn", () => {
  it("sends an active member in and clears their attempt counter", async () => {
    mocks.readStatus.mockResolvedValue({
      data: { status: "ACTIVE" },
      error: null,
    });
    await expect(signIn(IDLE_FORM_STATE, credentials())).rejects.toThrow(
      "REDIRECT /dashboard",
    );
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(mocks.rateLimitClear).toHaveBeenCalledWith("signin:user:crew_one");
  });

  it.each([
    ["an INACTIVE member", { status: "INACTIVE" }],
    ["a login with no member row", null],
  ])("signs %s straight back out", async (_label, data) => {
    mocks.readStatus.mockResolvedValue({ data, error: null });
    await expect(signIn(IDLE_FORM_STATE, credentials())).resolves.toEqual({
      ok: false,
      error: INACTIVE,
    });
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
    expect(mocks.rateLimitClear).not.toHaveBeenCalled();
  });

  it("keeps the session when the status cannot be read, and logs why", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = { code: "PGRST303", message: "JWT issued at future" };
    mocks.readStatus.mockResolvedValue({ data: null, error: failure });

    // The (app) guard reads the same row live on the next request and turns an
    // unusable account away, so nothing is let through here.
    await expect(
      signIn(IDLE_FORM_STATE, credentials({ next: "/orders" })),
    ).rejects.toThrow("REDIRECT /orders");
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(expect.any(String), failure);
    logged.mockRestore();
  });
});
