package io.github.bermudi.goblin;

import static org.junit.Assert.assertEquals;

import org.junit.Test;

public class BackPressTest {
    @Test
    public void thePageGoesFirstThenHistoryThenTheAppIsLeft() {
        assertEquals(BackPress.Step.DONE, BackPress.next("true", true));
        assertEquals(BackPress.Step.DONE, BackPress.next("true", false));
        assertEquals(BackPress.Step.HISTORY, BackPress.next("false", true));
        assertEquals(BackPress.Step.LEAVE, BackPress.next("false", false));
    }

    @Test
    public void aPageWithoutTheHookStillGoesBack() {
        assertEquals(BackPress.Step.HISTORY, BackPress.next("null", true));
        assertEquals(BackPress.Step.LEAVE, BackPress.next(null, false));
    }
}
