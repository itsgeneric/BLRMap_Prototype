"""
Async MongoDB Motor client for BLRNav.
Manages a single connection pool across the FastAPI lifespan.
"""
from motor.motor_asyncio import AsyncIOMotorClient, AsyncIOMotorDatabase
from core.config import MONGODB_URI

_client: AsyncIOMotorClient | None = None
_db: AsyncIOMotorDatabase | None = None


async def connect_db() -> None:
    """Call once at app startup (inside FastAPI lifespan)."""
    global _client, _db
    if not MONGODB_URI:
        print("⚠️  MONGODB_URI not set — MongoDB storage disabled.")
        return
    try:
        _client = AsyncIOMotorClient(MONGODB_URI, serverSelectionTimeoutMS=5000)
        _db = _client["blrnav"]
        # Confirm the connection is alive
        await _client.admin.command("ping")
        # Ensure indexes exist (idempotent)
        await _ensure_indexes()
        print("✅ Connected to MongoDB Atlas → blrnav")
    except Exception as exc:
        print(f"❌ MongoDB connection failed: {exc}")
        _client = None
        _db = None


async def close_db() -> None:
    """Call once at app shutdown."""
    global _client
    if _client:
        _client.close()
        print("MongoDB connection closed.")


def is_connected() -> bool:
    return _db is not None


def get_col(name: str):
    """Return a collection handle. Raises if not connected."""
    if _db is None:
        raise RuntimeError("MongoDB not connected — check MONGODB_URI in .env")
    return _db[name]


async def _ensure_indexes() -> None:
    """Create indexes on first connect. Safe to run multiple times."""
    db = _db
    # journeys: fast lookup by session and status
    await db["journeys"].create_index("session_id")
    await db["journeys"].create_index("status")
    await db["journeys"].create_index("context.time_of_day_hour")
    await db["journeys"].create_index("created_at")
    # route_decisions: compound index for O(1) aggregation
    await db["route_decisions"].create_index(
        [("hour_bucket", 1), ("grid_lat", 1), ("grid_lng", 1)]
    )
    # incidents: 2dsphere index for geo-queries + TTL auto-expiry index
    try:
        await db["incidents"].create_index([("location", "2dsphere")])
        await db["incidents"].create_index("expires_at", expireAfterSeconds=0)
        await db["incidents"].create_index("status")
    except Exception as e:
        print(f"⚠️ Failed to ensure incidents indexes: {e}")
    # recorded_routes: geospatial origin/destination/matched line + time/session lookups
    try:
        await db["recorded_routes"].create_index([("origin.point", "2dsphere")])
        await db["recorded_routes"].create_index([("destination.point", "2dsphere")])
        await db["recorded_routes"].create_index([("matched.geometry", "2dsphere")])
        await db["recorded_routes"].create_index("session_id")
        await db["recorded_routes"].create_index([("status", 1), ("context.is_peak_hour", 1), ("created_at", -1)])
    except Exception as e:
        print(f"⚠️ Failed to ensure recorded_routes indexes: {e}")
    # learned_shortcuts: entry/exit geospatial bridges + corridor verification lookup
    try:
        await db["learned_shortcuts"].create_index([("entry_point", "2dsphere")])
        await db["learned_shortcuts"].create_index([("exit_point", "2dsphere")])
        await db["learned_shortcuts"].create_index([("geometry", "2dsphere")])
        await db["learned_shortcuts"].create_index("bridge_key")
        await db["learned_shortcuts"].create_index([("verified", 1), ("active", 1), ("avg_saved_s", -1)])
    except Exception as e:
        print(f"⚠️ Failed to ensure learned_shortcuts indexes: {e}")
