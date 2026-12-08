# Coding standard

The rules this repo follows (backend, web and mobile). Each rule says **why** and points to an **example** in the code. Where a tool checks a rule, it says so; everything else is checked in code review.

Starting point: the recommended rule sets of `@eslint/js`, `typescript-eslint` and `eslint-plugin-react-hooks`, plus TypeScript `strict`. This document adds the project's own rules on top.

---

## 1. Tools and quality gates

| Rule | Why | Checked by |
|---|---|---|
| TypeScript `strict` in every workspace | whole classes of bugs (null, implicit `any`) become compile errors | `npx tsc --noEmit` in CI |
| ESLint with **zero warnings** (`npm run lint` from the repo root) | a warning that is allowed once is ignored forever | CI |
| Nothing is merged to `main` unless CI is green: lint, types, unit, integration, e2e, Docker image | `main` deploys to production | `.github/workflows/ci.yml` |
| **A rule exception is documented where it is made** | the next reader must know it is deliberate, not an oversight | review |

Example of a documented exception: `backend/src/sync/handlers/index.ts` (the one `any` in the source, with the reason above the `eslint-disable` line) and the comments in `eslint.config.mjs` (`any` allowed in tests for loosely typed mocks).

---

## 2. Formatting

- **2 spaces** for indentation, no tabs.
- **Single quotes** for strings.
- Keep a file's existing style when you change it.

*Why:* consistent layout means a diff only shows real changes.

---

## 3. Naming

| What | Style | Examples |
|---|---|---|
| Functions | camelCase, starts with a verb | `createStand`, `lockAreaInEstate`, `sendActivationEmail` |
| Functions that answer yes/no | reads as a question or a fact | `numberTaken`, `isStandStatus`, `isPasswordPwned` |
| Variables, parameters | camelCase, full words | `estateId`, `exceptStandId` |
| Constants (fixed values, limits, durations) | UPPER_SNAKE_CASE, unit in the name | `ACTIVATION_TOKEN_TTL_MS`, `MAX_BOUNDARY_FILE_BYTES`, `PAGE_SIZE`, `DEFAULT_DRIVE_MINUTES` |
| Types | PascalCase | `StandStatus`, `SyncHandler`, `WfsEditor` |
| Error classes | PascalCase, ends in `Error`, says what went wrong | `StandNotFoundError`, `StandNumberTakenError`, `RsvpClosedError` |
| React components and their files | PascalCase | `StandDetailsSheet.tsx`, `AreaPage.tsx` (pages end in `Page`) |
| React hooks | `use` + what it gives | `usePersistentState`, `useQuery` |
| Other `.ts` files | camelCase, named after what they contain | `standStatus.ts`, `mobileSessions.ts` |

*Why:* a name that says what something is and does needs no comment. The unit in a constant's name (`_MS`, `_BYTES`) prevents unit mistakes.

---

## 4. Structure and layers

```
routes  →  controllers / tRPC routers / sync handlers / QGIS   (adapters: HTTP, tRPC, sync, WFS-T)
        →  services                                            (business rules, once)
        →  db
```

- **Business rules live in a service, once.** Every client (website, iPhone app, QGIS, server-rendered pages) calls the same service.
  *Why:* copies of a rule drift apart. *Example:* `backend/src/services/stands.ts` is used by tRPC, the sync push and QGIS; `backend/src/services/activation.ts` replaced 7 copies of the invitation flow.
- **Services take plain values (ids, input objects), not `req`/`res`.**
  *Why:* the service can be called from any adapter and tested without HTTP.
- **Database access is injected.** A service function takes an `Executor` (the database or an open transaction) as its first argument.
  *Why:* the caller decides about the transaction, and tests can pass a fake. *Example:* `type Executor = Pick<typeof db, 'execute'>` in `services/stands.ts`: the function asks only for what it needs.
- **`backend/src/shared/` has no dependencies** on the database or the server.
  *Why:* the web and mobile apps import it too. *Example:* `shared/standStatus.ts`.
- **Access control is written once**, as tRPC middleware: `protectedProcedure`, `adminProcedure`, `managerProcedure`, `fieldProcedure` in `backend/src/trpc/trpc.ts`.
- **Extend by adding, not by editing a switch.** *Example:* a new sync mutation type is a new handler registered in the map in `backend/src/sync/handlers/index.ts`.
- **Imports use the `@/` alias** (`@/db`, `@/services/stands`, `@/components/...`) instead of long `../../` paths.

---

## 5. Functions

- **Small, one job, one level of abstraction.** A long function becomes a short one that calls well-named steps.
  *Example:* `handleInsert` / `handleUpdate` in `backend/src/qgis/controller.ts` read like a table of contents.
- **Guard clauses first, then the happy path**, instead of nested `if`s.
  *Example:* `assertInsideArea` in the QGIS controller; `forbidden(user)` at the start of each sync handler.
- **Values that always travel together become one parameter object.**
  *Example:* `WfsEditor = { estateId, userId, ip }` instead of three parameters on every QGIS handler.
- **Repeated handling becomes one helper.**
  *Example:* `answer()` in `backend/src/sync/handlers/stands.ts` maps the service errors to a sync result once.
- **Pure functions where possible**, with the current time passed in.
  *Example:* `resolveStatusDate` in `shared/standStatus.ts`.

---

## 6. Values and types

- **No magic numbers or strings:** give them a named constant (see naming).
  *Example:* `ACTIVATION_TOKEN_TTL_MS = 48 * 60 * 60 * 1000`, written as a calculation so the 48 hours are visible.
- **A fixed set of values is an `as const` array with a type and a type guard**, not a free string.
  *Example:* `STAND_STATUSES`, `StandStatus` and `isStandStatus` in `shared/standStatus.ts`; `FIELD_ROLES` in `trpc/trpc.ts`.
- **Every input from outside is validated with zod at the boundary:** forms (`backend/src/schemas/index.ts`), tRPC `.input(...)`, sync payloads (`payload` in each `SyncHandler`).
  *Why:* inside the boundary, the types can be trusted.

---

## 7. Errors

- **Services throw domain errors** (a class per case, see naming), not HTTP status codes.
  *Why:* the service doesn't know who called it.
- **Each adapter translates them**: tRPC maps them to a `TRPCError` (`backend/src/trpc/routers/manager/areas.ts`), the sync handlers to a `MutationResult`, QGIS to a `WfsException`.
- **Everything else goes to the central error handler** (`backend/src/middlewares/errorHandler.ts`): one answer format with stable codes (`NOT_FOUND`, `FORBIDDEN`, …) and a request id, and no internals shown to the user.
- **Side work must not break the main flow.** The audit log and the HIBP password check log their own failures instead of throwing (`services/audit.ts`, `services/hibp.ts`).
- Server code logs with the logger (`backend/src/utils/logger.ts`), not `console.log`. Exception: the command-line scripts in `backend/src/db/` (migrate, seed, reset).

---

## 8. Comments

1. **A header comment on every module** that says what it is responsible for (and its non-obvious decisions).
2. **JSDoc on exported functions that other modules call** (services, shared, utils): what it does, what it throws, whether it must run in a transaction. Not on self-explanatory controllers or schema tables, where the names are enough.
3. **Inline comments only explain *why*** (a rule, a trade-off, a trap). If you want to explain *what*, extract a function and name it instead.
4. **One divider style:** `// ── Name ──`. A file that needs many dividers should probably be split.
5. **No commented-out code** (git keeps the history) and **no TODO without an issue**.

*Example:* the header of `backend/src/services/stands.ts`, the JSDoc on `lockAreaInEstate` (says *why* it locks).

---

## 9. Tests

- **Unit tests sit next to the code they test** and have its name: `services/hibp.ts` → `services/hibp.test.ts`. Same rule in backend, web and mobile.
  *Why:* a test moves with its file, and a file without a test is easy to spot.
- **Tests that need a database or a worker thread live in `backend/src/tests/`** (`integration/`, `e2e/`, `workers/`), grouped by feature.
  *Why:* they test a flow, not one file.
- **SQL and PostGIS logic is tested against a real database**, not mocked. *Why:* a mock only tests my assumptions about the database.
- **Test names read like a specification**, one behaviour per test, Arrange / Act / Assert.
  *Example:* `shared/standStatus.test.ts`: "keeps the old date when the status stays the same".
- **Tests are not shipped:** `backend/tsconfig.build.json` builds only the app.
- **No refactoring without tests** for the code being changed.

---

## 10. Git and pull requests

- **One branch per task**, named `carlcastell/<topic>`, with the issue key when there is one: `carlcastell/hun-97-dashboard`.
- **Commit subject in the imperative, in English, saying what changes:** "Extract the activation flow into services/activation.ts". Add the issue key when there is one: "Dashboard in the React app (HUN-97)".
- **One logical change per commit.** A refactoring commit doesn't change behaviour; a bug found while refactoring is reported and fixed in its own commit.
  *Why:* each commit can be reviewed, reverted and found with `git bisect` on its own.
- **Moves keep their history:** `git mv`, so `git log --follow` still works.
- **Everything goes through a pull request** with CI green before merge; the PR description says what changed, how it was tested and what was found on the way.
- **No secrets in git:** `.env` files are ignored; only `.env.example` templates are committed. Read every line of a commit before committing it, especially generated code.
