// `run.ts check <name> <dir>`: dispatches to the check modules. The D1 checks live in
// check-d1.ts, the R2 and Vectorize checks in check-r2-vectors.ts.

import { postloadD1, precopyAssert } from "./check-d1"
import { runPostloadR2, runPostloadVectors } from "./check-r2-vectors"
import type { CheckRun } from "./types"

export const run: CheckRun = (args) => {
  switch (args.name) {
    case "precopy-assert":
      return precopyAssert(args)
    case "postload-d1":
      return postloadD1(args)
    case "postload-r2":
      return runPostloadR2(args)
    case "postload-vectors":
      return runPostloadVectors(args)
  }
}
