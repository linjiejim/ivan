import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { placeholderSecrets } from "./config.ts";

const example = readFileSync(new URL("../../../.env.example", import.meta.url), "utf8");
const valueOf = (key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(example)![1]!;
const fromExample = {
  authSecret: valueOf("BETTER_AUTH_SECRET"),
  internalSecret: valueOf("INTERNAL_SECRET"),
};

describe("占位密钥（自部署）", () => {
  it("对外提供服务时，.env.example 里的占位值会被认出来", () => {
    expect(placeholderSecrets({ publicUrl: "https://ivan.example.com", ...fromExample })).toEqual([
      "BETTER_AUTH_SECRET",
      "INTERNAL_SECRET",
    ]);
  });
  it("只在本机用、或者已经换成随机值时放行", () => {
    expect(placeholderSecrets({ publicUrl: "http://localhost:18905", ...fromExample })).toEqual([]);
    expect(
      placeholderSecrets({
        publicUrl: "https://ivan.example.com",
        authSecret: "k3J9random",
        internalSecret: "p0Q2random",
      }),
    ).toEqual([]);
  });
});
