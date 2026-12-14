package com.blrmap.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class FixFilterTest {

    private final FixFilter filter = new FixFilter();

    @Test
    public void theFirstReadingAndSteadyOnesPass() {
        assertTrue(filter.accept(1000, 8));
        assertTrue(filter.accept(2000, 8));
        assertTrue(filter.accept(3000, 12));
    }

    @Test
    public void anOlderOrRepeatedReadingIsDropped() {
        assertTrue(filter.accept(5000, 8));
        assertFalse(filter.accept(5000, 8));
        assertFalse(filter.accept(4000, 3));
    }

    @Test
    public void twoProvidersForTheSameMomentCountOnceUnlessTheSecondIsBetter() {
        assertTrue(filter.accept(1000, 10));
        assertFalse(filter.accept(1200, 10));
        assertTrue(filter.accept(1400, 4));
    }

    @Test
    public void aRoughNetworkReadingDoesNotOverrideGoodSatelliteOnes() {
        assertTrue(filter.accept(1000, 6));
        assertFalse(filter.accept(2000, 800));
        assertTrue(filter.accept(3000, 7));
    }

    @Test
    public void whenSatellitesAreLostARoughReadingIsUsedAfterAWhile() {
        assertTrue(filter.accept(1000, 6));
        assertFalse(filter.accept(8000, 80));
        assertTrue(filter.accept(11001, 80));
        assertTrue(filter.accept(12000, 8));
    }

    @Test
    public void unknownAccuracyIsTreatedAsRough() {
        assertTrue(filter.accept(1000, 5));
        assertFalse(filter.accept(2000, 0));
    }
}
