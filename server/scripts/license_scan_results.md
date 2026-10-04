# License scan — improved-reading-quality dependencies

Traceability: TASK-NFRSEC-RDQ-002 (NFR-SEC-002 / ART-2 no-copyleft).

Ran via `pip-licenses` against the packages added to `server/requirements.txt`
for this feature (2026-09-16):

| Name       | Version | License      |
|------------|---------|--------------|
| fastapi    | 0.139.0 | MIT          |
| httpx      | 0.28.1  | BSD License  |
| psutil     | 7.2.2   | BSD-3-Clause |
| pydantic   | 2.13.4  | MIT          |
| pyloudnorm | 0.2.0   | MIT          |
| pytest     | 9.1.1   | MIT          |
| pytest-cov | 7.1.0   | MIT          |
| soundfile  | 0.14.0  | BSD License  |
| uvicorn    | 0.49.0  | BSD-3-Clause |

Result: all permissive (MIT / BSD-3-Clause), no copyleft licenses found.
Satisfies ART-2.
