import test from "node:test";
import assert from "node:assert/strict";
import type { ContainerStatus } from "../shared/control";
import {
  hasUnsavedImageChoice,
  planTurnOn,
  rpcErrorMessage,
  type SettingsDraft,
} from "../client/container-switch-control";

function effective(
  image = "mcr.microsoft.com/devcontainers/javascript-node:24",
  memory = "3g",
): ContainerStatus["effective"] {
  return {
    image,
    imageOrigin: "default",
    memory,
    memoryOrigin: "default",
    cpus: 2,
    cpusOrigin: "default",
    pidsLimit: 512,
    pidsOrigin: "default",
  };
}

function statusFor(options: {
  mode?: "own" | "shared";
  sharedAvailable?: boolean;
  unavailableReason?: string | null;
}): Pick<ContainerStatus, "mode" | "modeSettings"> {
  const sharedAvailable = options.sharedAvailable ?? true;
  return {
    mode: options.mode ?? "own",
    modeSettings: {
      own: { overrides: {}, effective: effective() },
      shared: {
        overrides: { memory: "4g" },
        effective: effective(undefined, "4g"),
        available: sharedAvailable,
        unavailableReason: sharedAvailable
          ? null
          : (options.unavailableReason ?? "The shared container is not available."),
      },
    },
  };
}

function draft(patch: Partial<SettingsDraft> = {}): SettingsDraft {
  return {
    mode: "shared",
    image: "",
    memory: "",
    cpus: "",
    pidsLimit: "",
    ...patch,
  };
}

test("turning on applies an unsaved mode and overrides draft before starting", () => {
  const plan = planTurnOn(
    statusFor({ mode: "own" }),
    draft({ image: "custom/image:1", memory: "6g" }),
  );
  assert.equal(plan.ok, true);
  if (!plan.ok) return;
  assert.equal(plan.mode, "shared");
  assert.equal(plan.applyDraft, true);
  assert.deepEqual(plan.patch, {
    image: "custom/image:1",
    memory: "6g",
  });
});

test("turning on does not start when the chosen mode is unavailable", () => {
  const reason = "/repo is not in the shared folders.";
  const plan = planTurnOn(
    statusFor({ mode: "own", sharedAvailable: false, unavailableReason: reason }),
    draft(),
  );
  assert.equal(plan.ok, false);
  if (plan.ok) return;
  assert.equal(plan.error, reason);

  const alreadyShared = planTurnOn(
    statusFor({ mode: "shared", sharedAvailable: false, unavailableReason: reason }),
    null,
  );
  assert.equal(alreadyShared.ok, false);
  if (alreadyShared.ok) return;
  assert.equal(alreadyShared.error, reason);
});

test("turning on validates unsaved overrides like Save settings", () => {
  const plan = planTurnOn(
    statusFor({ mode: "own" }),
    draft({ mode: "own", memory: "not-a-size" }),
  );
  assert.equal(plan.ok, false);
  if (plan.ok) return;
  assert.match(plan.error, /memory/i);
});

test("RPC errors show only the message", () => {
  assert.equal(
    rpcErrorMessage({
      userMessage: "/repo is not in the shared folders.",
      message:
        "/repo is not in the shared folders. requestType=plugin.rpc.invoke.request code=handler_error",
    }),
    "/repo is not in the shared folders.",
  );
  assert.equal(
    rpcErrorMessage(
      new Error(
        "Request failed: /repo is not in the shared folders. requestType=plugin.rpc.invoke.request code=handler_error",
      ),
    ),
    "/repo is not in the shared folders.",
  );
  assert.equal(
    rpcErrorMessage(
      new Error(
        "Request failed: /repo is not in the shared folders. (requestType=plugin.rpc.invoke.request code=handler_error)",
      ),
    ),
    "/repo is not in the shared folders.",
  );
  assert.equal(rpcErrorMessage(new Error("Plain failure")), "Plain failure");
  assert.equal(rpcErrorMessage({ userMessage: "Request failed: It is off." }), "It is off.");
});

test("a download on offer waits while the draft picks another image", () => {
  const status = statusFor({ mode: "own" });
  assert.equal(hasUnsavedImageChoice(status, null), false);
  assert.equal(hasUnsavedImageChoice(status, draft({ mode: "own", memory: "6g" })), false);
  assert.equal(hasUnsavedImageChoice(status, draft({ mode: "own", image: "golang:1" })), true);
  assert.equal(hasUnsavedImageChoice(status, draft({ mode: "shared" })), true);
});
