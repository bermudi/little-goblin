package io.github.bermudi.goblin;

final class BackPress {

    enum Step {
        DONE,
        HISTORY,
        LEAVE,
    }

    private BackPress() {}

    static String ask(boolean canGoBack) {
        return "window.goblinBack ? window.goblinBack(" + canGoBack + ") : false";
    }

    static Step next(String pageAnswer, boolean canGoBack) {
        if ("true".equals(pageAnswer)) {
            return Step.DONE;
        }
        return canGoBack ? Step.HISTORY : Step.LEAVE;
    }
}
