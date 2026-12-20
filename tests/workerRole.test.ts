import { describe, expect, it } from "vitest";
import { createWorkerRole } from "../src/lib/wallet/workerRole";

describe("wallet worker role", () => {
  it("a worker that opened the real wallet refuses a gift wallet", () => {
    const role = createWorkerRole();
    role.claim("main");
    role.claim("main");
    expect(() => role.claim("gift")).toThrow(/main/);
    expect(role.current).toBe("main");
  });
  it("a gift worker refuses the real wallet", () => {
    const role = createWorkerRole();
    role.claim("gift");
    role.claim("gift");
    expect(() => role.claim("main")).toThrow(/gift/);
    expect(role.current).toBe("gift");
  });
});
