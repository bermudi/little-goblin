package io.github.bermudi.goblin;

import android.Manifest;

import com.getcapacitor.Plugin;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;

@CapacitorPlugin(name = "GoblinCamera", permissions = { @Permission(alias = "camera", strings = { Manifest.permission.CAMERA }) })
public class GoblinCameraPlugin extends Plugin {
}
