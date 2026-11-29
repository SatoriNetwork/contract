import pytest
from fastapi.testclient import TestClient

from app import main

# No `with`: the lifespan (which dials the chain) never runs. An unrouted
# /gasless/ path answers 404 but still passes through the rate limit.
PATH = "/gasless/none"


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(main.settings, "rate_limit_per_minute", 2)
    main._hits.clear()
    yield TestClient(main.app)
    main._hits.clear()


def test_each_caller_has_its_own_limit(client):
    a, b = {"X-Real-IP": "203.0.113.1"}, {"X-Real-IP": "203.0.113.2"}
    assert [client.get(PATH, headers=a).status_code for _ in range(2)] == [404, 404]
    limited = client.get(PATH, headers=a)
    assert limited.status_code == 429
    assert limited.json() == {"detail": "rate limited"}
    assert 1 <= int(limited.headers["Retry-After"]) <= 60
    assert client.get(PATH, headers=b).status_code == 404


def test_429_reaches_a_browser_page(client):
    h = {"X-Real-IP": "203.0.113.3", "Origin": "https://games.satorinet.io"}
    for _ in range(2):
        client.get(PATH, headers=h)
    limited = client.get(PATH, headers=h)
    assert limited.status_code == 429
    assert limited.headers["access-control-allow-origin"] == "*"
    assert "retry-after" in limited.headers["access-control-expose-headers"].lower()


def test_preflight_does_not_use_the_limit(client):
    h = {"X-Real-IP": "203.0.113.4", "Origin": "https://games.satorinet.io",
         "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type"}
    for _ in range(5):
        assert client.options("/gasless/quote", headers=h).status_code == 200
    assert client.get(PATH, headers={"X-Real-IP": "203.0.113.4"}).status_code == 404


def test_without_the_header_the_peer_address_counts(client):
    for _ in range(2):
        client.get(PATH)
    assert client.get(PATH).status_code == 429


def test_idle_callers_are_swept(client, monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(main.time, "monotonic", lambda: clock[0])
    for i in range(1001):
        main._hits[f"198.51.100.{i}"].append(clock[0])
    clock[0] += 61
    client.get(PATH, headers={"X-Real-IP": "203.0.113.5"})
    assert list(main._hits) == ["203.0.113.5"]
