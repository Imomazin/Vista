import test from "node:test";
import assert from "node:assert/strict";
import { aiConfig, discoveryDailyBudget } from "./intel/discovery-ai";
test("Discovery budget honours explicit zero and rejects invalid configuration",()=>{
 assert.equal(discoveryDailyBudget(""),400);assert.equal(discoveryDailyBudget("0"),0);assert.equal(discoveryDailyBudget("15"),15);
 for(const v of ["-1","NaN","3.2","1e8","9007199254740992"])assert.throws(()=>discoveryDailyBudget(v),/budget configuration/);
 assert.equal(aiConfig({VISTA_DISCOVERY_AI:"typo"}).mode,"off");assert.equal(aiConfig({}).mode,"public");
});
