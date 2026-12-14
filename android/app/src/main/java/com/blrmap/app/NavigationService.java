package com.blrmap.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.location.LocationRequest;
import android.os.Build;
import android.os.Bundle;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.ServiceCompat;

/**
 * Runs for the length of a trip, so that location keeps arriving while the app is in the background or the screen is off.
 * It is a "location" foreground service: Android requires its notification, which shows the next turn and an End button.
 * It is started only while the app is on screen, so no "all the time" location permission is needed.
 */
public class NavigationService extends Service {

    /** What the service reports to the app (see NavigationPlugin). Same process, so a plain callback. */
    interface Listener {
        void onFix(Location location, long epochMs);
        void onEndRequested();
        void onProblem(String message);
    }

    static volatile Listener listener;
    static volatile boolean running = false;
    /** asked to start, and not yet asked to stop */
    static volatile boolean wanted = false;

    static final String ACTION_START = "com.blrmap.app.NAV_START";
    static final String ACTION_END = "com.blrmap.app.NAV_END";
    private static final String ACTION_STOP = "com.blrmap.app.NAV_STOP";
    static final String EXTRA_TITLE = "title";
    static final String EXTRA_TEXT = "text";

    private static final String TAG = "NavigationService";
    private static final String CHANNEL = "navigation";
    private static final String CHANNEL_DONE = "navigation_done";
    static final int ONGOING_ID = 4101;
    private static final int DONE_ID = 4102;
    private static final long MAX_TRIP_MS = 12L * 60 * 60 * 1000;

    private static String title = "Navigating";
    private static String text = "";

    private LocationManager locationManager;
    private PowerManager.WakeLock wakeLock;
    private boolean listening = false;
    private final FixFilter filter = new FixFilter();

    private final LocationListener onLocation = new LocationListener() {
        @Override
        public void onLocationChanged(Location location) {
            long atMs = location.getElapsedRealtimeNanos() / 1_000_000L;
            if (!filter.accept(atMs, location.hasAccuracy() ? location.getAccuracy() : 0)) return;
            Listener to = listener;
            // the phone's own clock, like the web view's readings, not the satellite clock
            if (to != null) to.onFix(location, System.currentTimeMillis() - (SystemClock.elapsedRealtime() - atMs));
        }

        @Override
        public void onProviderDisabled(String provider) {
            Listener to = listener;
            if (to != null && LocationManager.GPS_PROVIDER.equals(provider)) {
                to.onProblem("Location is switched off. Turn it on to keep navigating.");
            }
        }

        @Override
        public void onProviderEnabled(String provider) {}

        @Override
        public void onStatusChanged(String provider, int status, Bundle extras) {} // needed before Android 11
    };

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if (ACTION_END.equals(action)) {
            wanted = false;
            Listener to = listener;
            if (to != null) to.onEndRequested();
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!ACTION_START.equals(action)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        title = intent.getStringExtra(EXTRA_TITLE) != null ? intent.getStringExtra(EXTRA_TITLE) : "Navigating";
        text = intent.getStringExtra(EXTRA_TEXT) != null ? intent.getStringExtra(EXTRA_TEXT) : "";
        try {
            createChannels(this);
            ServiceCompat.startForeground(
                this,
                ONGOING_ID,
                build(this),
                Build.VERSION.SDK_INT >= 29 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION : 0
            );
            running = true;
            startListening();
        } catch (Exception e) {
            Log.e(TAG, "Could not start background navigation", e);
            Listener to = listener;
            if (to != null) to.onProblem("Navigation cannot run in the background: " + e.getMessage());
            stopSelf();
        }
        return START_NOT_STICKY; // a trip cannot resume without the app, so Android must not restart this by itself
    }

    /**
     * Ends the trip's service. A service that Android is still starting must be allowed to show its notification first
     * (stopping it earlier crashes the app), so in that case the request is queued behind the start.
     */
    static void stop(Context context) {
        Intent intent = new Intent(context, NavigationService.class);
        boolean starting = wanted && !running;
        wanted = false;
        if (starting) {
            try {
                context.startService(intent.setAction(ACTION_STOP));
                return;
            } catch (Exception e) {
                Log.w(TAG, "Could not queue the stop: " + e.getMessage());
            }
        }
        context.stopService(intent);
    }

    private void startListening() {
        if (listening) return;
        listening = true;
        PowerManager power = (PowerManager) getSystemService(Context.POWER_SERVICE);
        wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "blrmap:navigation");
        wakeLock.acquire(MAX_TRIP_MS); // keeps the processor awake to follow the route with the screen off

        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        for (String provider : new String[] {"fused", LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER}) {
            if (!locationManager.getAllProviders().contains(provider)) continue;
            try {
                if (Build.VERSION.SDK_INT >= 31 && "fused".equals(provider)) {
                    LocationRequest request = new LocationRequest.Builder(1000L)
                        .setQuality(LocationRequest.QUALITY_HIGH_ACCURACY)
                        .build();
                    locationManager.requestLocationUpdates(provider, request, getMainExecutor(), onLocation);
                } else {
                    locationManager.requestLocationUpdates(provider, 1000L, 0f, onLocation, Looper.getMainLooper());
                }
            } catch (SecurityException | IllegalArgumentException e) {
                Log.w(TAG, "No location updates from " + provider + ": " + e.getMessage());
            }
        }
    }

    @Override
    public void onDestroy() {
        running = false;
        listening = false;
        if (locationManager != null) locationManager.removeUpdates(onLocation);
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    // ------------------------------------------------------------------------------------------- notifications

    private static void createChannels(Context context) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        NotificationChannel ongoing = new NotificationChannel(CHANNEL, "Navigation", NotificationManager.IMPORTANCE_LOW);
        ongoing.setDescription("The next turn while a trip is running");
        manager.createNotificationChannel(ongoing);
        manager.createNotificationChannel(
            new NotificationChannel(CHANNEL_DONE, "Trip finished", NotificationManager.IMPORTANCE_DEFAULT));
    }

    private static PendingIntent openApp(Context context) {
        Intent open = new Intent(context, MainActivity.class)
            .setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static Notification build(Context context) {
        PendingIntent end = PendingIntent.getService(
            context, 1, new Intent(context, NavigationService.class).setAction(ACTION_END),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_navigation)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(openApp(context))
            .addAction(0, "End trip", end)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build();
    }

    private static void post(Context context, int id, Notification notification) {
        try {
            NotificationManagerCompat.from(context).notify(id, notification);
        } catch (SecurityException e) {
            Log.w(TAG, "Notifications are not allowed: " + e.getMessage()); // navigation itself carries on
        }
    }

    /** New text on the running notification. Does nothing when no trip is running. */
    static void show(Context context, String newTitle, String newText) {
        title = newTitle;
        text = newText;
        if (running) post(context, ONGOING_ID, build(context));
    }

    /** A last, dismissable notification after the service has stopped (for example "You have arrived"). */
    static void showFinished(Context context, String doneTitle, String doneText) {
        createChannels(context);
        post(context, DONE_ID, new NotificationCompat.Builder(context, CHANNEL_DONE)
            .setSmallIcon(R.drawable.ic_stat_navigation)
            .setContentTitle(doneTitle)
            .setContentText(doneText)
            .setContentIntent(openApp(context))
            .setAutoCancel(true)
            .setTimeoutAfter(10L * 60 * 1000)
            .build());
    }

    static void clearFinished(Context context) {
        NotificationManagerCompat.from(context).cancel(DONE_ID);
    }
}
