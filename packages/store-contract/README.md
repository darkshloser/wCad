# @wcad/store-contract — the storage contract

| File | What is in it |
|---|---|
| `GeometryStore.ts` | The one storage interface (P4) and element records. |
| `conformance.ts` | Conformance suite every store must pass (G3). |
| `memoryStore.ts` | In-memory reference store. |
| `wireFormat.ts` | Binary format WCE1 for the working copy and cells; `ElementEncoder` writes it one element at a time in pieces (streamed cells). |
| `text.ts` | Text rules shared by the API, the browser and (by test cases) the worker. |
| `kinds.ts` | Numeric element kinds. |

`test-data/` holds test cases shared between TypeScript and Python (`csv_cases.json`,
`text_cases.json`): change both implementations or neither.
