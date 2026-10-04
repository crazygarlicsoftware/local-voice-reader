"""Import smoke test — proves the scaffold imports and discovery runs clean.

Traceability: TASK-REQ5-RDQ-001 (US-REQ5-01 / AC-01).

This is the one test in the scaffold that actually runs and passes. Importing a
module of NotImplementedError stubs is safe: the error only fires on call.
"""
import normalizer
import normalizer_data


def test_public_surface_present():
    assert callable(normalizer.normalize)
    assert isinstance(normalizer_data.UNITS, dict)
    assert isinstance(normalizer_data.ACRONYMS, dict)
    assert isinstance(normalizer_data.SYMBOLS, dict)
    assert isinstance(normalizer_data.LATIN_ABBREVIATIONS, dict)
