"""Zero network I/O guarantee for normalize() (ART-1 / NFR-SEC-001).

Traceability: TASK-NFRSEC-RDQ-001. Pairs with a static import review of
normalizer.py confirming no network libraries are imported.
"""
import socket

import pytest

import normalizer


def test_normalize_makes_no_socket_connection(monkeypatch):
    def _boom(*args, **kwargs):
        raise AssertionError("normalize() attempted a network connection")

    monkeypatch.setattr(socket.socket, "connect", _boom)
    normalizer.normalize("128MB of RAM must stay on device")
