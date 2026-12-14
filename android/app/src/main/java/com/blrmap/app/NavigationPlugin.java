package com.blrmap.app;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.Location;
import android.os.Build;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/** The app's side of NavigationService (see lib/background.ts). */
@CapacitorPlugin(
    name = "Navigation",
    permissions = { @Permission(alias = "notifications", strings = { "android.permission.POST_NOTIFICATIONS" }) }
)
public class NavigationPlugin extends Plugin implements NavigationService.Listener {

    private static volatile boolean requestingPermission = false;

    static boolean isRequestingPermission() {
        return requestingPermission;
    }

    @Override
    public void load() {
        NavigationService.listener = this;
    }

    @PluginMethod
    public void start(PluginCall call) {
        if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.ACCESS_FINE_LOCATION)
                != PackageManager.PERMISSION_GRANTED) {
            call.reject("Allow precise location to keep navigating in the background.");
            return;
        }
        NavigationService.listener = this;
        NavigationService.clearFinished(getContext());
        Intent intent = new Intent(getContext(), NavigationService.class)
            .setAction(NavigationService.ACTION_START)
            .putExtra(NavigationService.EXTRA_TITLE, call.getString("title", "Navigating"))
            .putExtra(NavigationService.EXTRA_TEXT, call.getString("text", ""));
        try {
            NavigationService.wanted = true;
            ContextCompat.startForegroundService(getContext(), intent);
        } catch (Exception e) {
            call.reject("Navigation cannot run in the background: " + e.getMessage());
            return;
        }
        // the service already runs; the permission only decides whether its notification can be seen
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestingPermission = true;
            requestPermissionForAlias("notifications", call, "afterNotificationPermission");
            return;
        }
        resolve(call, true);
    }

    @PermissionCallback
    private void afterNotificationPermission(PluginCall call) {
        requestingPermission = false;
        boolean allowed = getPermissionState("notifications") == PermissionState.GRANTED;
        resolve(call, allowed);
    }

    private void resolve(PluginCall call, boolean notifications) {
        JSObject answer = new JSObject();
        answer.put("notifications", notifications);
        call.resolve(answer);
    }

    @PluginMethod
    public void update(PluginCall call) {
        NavigationService.show(getContext(), call.getString("title", "Navigating"), call.getString("text", ""));
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        NavigationService.stop(getContext());
        String title = call.getString("title");
        if (title != null) NavigationService.showFinished(getContext(), title, call.getString("text", ""));
        call.resolve();
    }

    @Override
    public void onFix(Location location, long epochMs) {
        JSObject fix = new JSObject();
        fix.put("latitude", location.getLatitude());
        fix.put("longitude", location.getLongitude());
        fix.put("accuracy", location.hasAccuracy() ? location.getAccuracy() : 50);
        if (location.hasSpeed()) fix.put("speed", location.getSpeed());
        if (location.hasBearing()) fix.put("heading", location.getBearing());
        fix.put("time", epochMs);
        notifyListeners("location", fix);
    }

    @Override
    public void onEndRequested() {
        notifyListeners("endRequested", new JSObject(), true); // kept until the app can handle it
    }

    @Override
    public void onProblem(String message) {
        JSObject data = new JSObject();
        data.put("message", message);
        notifyListeners("problem", data);
    }

    @Override
    protected void handleOnDestroy() {
        // the screen that follows the route is gone, so there is nothing left to navigate
        NavigationService.stop(getContext());
        if (NavigationService.listener == this) NavigationService.listener = null;
    }
}
