"""pytest bootstrap for server/.

Traceability: TASK-REQ5-RDQ-001 (US-REQ5-01 / AC-01).

Placing conftest.py at server/ makes pytest insert this directory onto sys.path
(prepend import mode), so tests under server/tests/ can ``import normalizer`` and
``import normalizer_data`` as top-level modules. No fixtures required yet.
"""
