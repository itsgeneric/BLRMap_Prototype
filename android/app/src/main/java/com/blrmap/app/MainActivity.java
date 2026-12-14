package com.blrmap.app;

import android.Manifest;
import android.app.PictureInPictureParams;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.util.Rational;
import androidx.activity.OnBackPressedCallback;
import androidx.annotation.NonNull;
import androidx.annotation.RequiresApi;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final String TAG = "MainActivity";
    private static final int LOCATION_REQUEST_CODE = 1001;

    private volatile boolean pipEnabled = false;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(KeepAwakePlugin.class); // keeps the screen on during a trip
        registerPlugin(NavigationPlugin.class); // location and notification while the app is in the background
        registerPlugin(PipPlugin.class); // Picture-in-Picture floating window on Home during a trip
        super.onCreate(savedInstanceState);

        // During a trip the Back button leaves the app running behind other apps instead of closing it (and the trip)
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (NavigationService.running) {
                    moveTaskToBack(true);
                    return;
                }
                setEnabled(false);
                getOnBackPressedDispatcher().onBackPressed();
                setEnabled(true);
            }
        });

        // Prompt user for Location permission the moment the app opens
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
                != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(
                this,
                new String[]{
                    Manifest.permission.ACCESS_FINE_LOCATION,
                    Manifest.permission.ACCESS_COARSE_LOCATION
                },
                LOCATION_REQUEST_CODE
            );
        }
    }

    boolean isPipSupported() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            && getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE);
    }

    boolean isInPipModeNow() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && isInPictureInPictureMode();
    }

    void setPipEnabled(boolean enabled) {
        this.pipEnabled = enabled;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && isPipSupported()) {
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                try {
                    setPictureInPictureParams(buildPipParams(enabled));
                } catch (Exception e) {
                    Log.w(TAG, "Could not update Picture-in-Picture params: " + e.getMessage());
                }
            });
        }
    }

    boolean enterPipMode() {
        if (!isPipSupported()) return false;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false;
        if (isFinishing() || isDestroyed() || isInPictureInPictureMode()) return false;
        try {
            return enterPictureInPictureMode(buildPipParams(true));
        } catch (Exception e) {
            Log.w(TAG, "Could not enter Picture-in-Picture mode: " + e.getMessage());
            return false;
        }
    }

    @RequiresApi(api = Build.VERSION_CODES.O)
    private PictureInPictureParams buildPipParams(boolean autoEnter) {
        PictureInPictureParams.Builder builder = new PictureInPictureParams.Builder()
            .setAspectRatio(new Rational(3, 4));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setAutoEnterEnabled(autoEnter);
            builder.setSeamlessResizeEnabled(true);
        }
        return builder.build();
    }

    @Override
    public void onUserLeaveHint() {
        super.onUserLeaveHint();
        if ((pipEnabled || NavigationService.wanted) && !NavigationPlugin.isRequestingPermission()) {
            enterPipMode();
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            boolean inPip = isInPictureInPictureMode();
            PipPlugin.notifyModeChanged(inPip);
            if (!inPip && isPipSupported()) {
                try {
                    setPictureInPictureParams(buildPipParams(pipEnabled));
                } catch (Exception e) {
                    Log.w(TAG, "Could not refresh Picture-in-Picture params: " + e.getMessage());
                }
            }
        }
    }

    @Override
    public void onPictureInPictureModeChanged(boolean isInPictureInPictureMode, @NonNull Configuration newConfig) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
        PipPlugin.notifyModeChanged(isInPictureInPictureMode);
    }
}
