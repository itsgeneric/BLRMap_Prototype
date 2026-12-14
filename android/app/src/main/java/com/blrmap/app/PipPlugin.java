package com.blrmap.app;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Bridges Android Picture-in-Picture mode to the web app (see lib/pip.ts).
 * When enabled (during active navigation), leaving the app via the Home button
 * or Home gesture shrinks MainActivity into a floating navigation window.
 */
@CapacitorPlugin(name = "PictureInPicture")
public class PipPlugin extends Plugin {

    private static volatile PipPlugin instance;
    private static volatile boolean lastKnownActive = false;

    @Override
    public void load() {
        instance = this;
        MainActivity activity = getMainActivity();
        if (activity != null) {
            lastKnownActive = activity.isInPipModeNow();
        }
    }

    @PluginMethod
    public void setEnabled(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        MainActivity activity = getMainActivity();
        if (activity != null) {
            activity.setPipEnabled(enabled);
        }
        call.resolve();
    }

    @PluginMethod
    public void isSupported(PluginCall call) {
        MainActivity activity = getMainActivity();
        JSObject result = new JSObject();
        result.put("supported", activity != null && activity.isPipSupported());
        call.resolve(result);
    }

    @PluginMethod
    public void isActive(PluginCall call) {
        MainActivity activity = getMainActivity();
        boolean active = activity != null ? activity.isInPipModeNow() : lastKnownActive;
        lastKnownActive = active;
        JSObject result = new JSObject();
        result.put("active", active);
        call.resolve(result);
    }

    @PluginMethod
    public void enter(PluginCall call) {
        MainActivity activity = getMainActivity();
        if (activity == null) {
            JSObject result = new JSObject();
            result.put("entered", false);
            call.resolve(result);
            return;
        }
        activity.runOnUiThread(() -> {
            boolean entered = activity.enterPipMode();
            JSObject result = new JSObject();
            result.put("entered", entered);
            call.resolve(result);
        });
    }

    static void notifyModeChanged(boolean active) {
        lastKnownActive = active;
        PipPlugin plugin = instance;
        if (plugin != null) {
            JSObject data = new JSObject();
            data.put("active", active);
            plugin.notifyListeners("modeChanged", data, true);
        }
    }

    private MainActivity getMainActivity() {
        if (getActivity() instanceof MainActivity) {
            return (MainActivity) getActivity();
        }
        return null;
    }

    @Override
    protected void handleOnDestroy() {
        if (instance == this) {
            instance = null;
        }
    }
}
