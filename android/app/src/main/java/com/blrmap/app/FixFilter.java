package com.blrmap.app;

/**
 * Decides which location readings to pass on. Several providers report at once (fused, satellite, network), so readings
 * arrive twice, out of order, or much rougher than the one before. No Android classes here, so it can be unit tested.
 */
final class FixFilter {

    static final long DUPLICATE_MS = 700;      // two providers answering for the same moment
    static final long STALE_AFTER_MS = 10000;  // after this long without a good reading, a rough one is better than none

    private boolean has = false;
    private long lastMs;
    private float lastAccuracyM;

    /** @param atMs time of the reading on a clock that never jumps; accuracyM &lt;= 0 means unknown. */
    boolean accept(long atMs, float accuracyM) {
        float accuracy = accuracyM > 0 ? accuracyM : 100f;
        if (has) {
            long age = atMs - lastMs;
            if (age <= 0) return false;
            if (age < DUPLICATE_MS && accuracy >= lastAccuracyM) return false;
            boolean muchRougher = accuracy > lastAccuracyM * 1.5f + 10f;
            if (muchRougher && age < STALE_AFTER_MS) return false;
        }
        has = true;
        lastMs = atMs;
        lastAccuracyM = accuracy;
        return true;
    }
}
