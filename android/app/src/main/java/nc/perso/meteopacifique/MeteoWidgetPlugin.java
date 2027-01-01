package nc.perso.meteopacifique;

import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** Pont appli → widget : mémorise le lieu et les unités, et propose d'épingler le widget. */
@CapacitorPlugin(name = "MeteoWidget")
public class MeteoWidgetPlugin extends Plugin {

    @PluginMethod
    public void setPlace(PluginCall call) {
        Double lat = call.getDouble("lat"), lon = call.getDouble("lon");
        if (lat != null && lon != null) MeteoWidgetProvider.savePlace(getContext(), call.getString("name", "Lieu"), lat, lon);
        call.resolve();
    }

    @PluginMethod
    public void setUnits(PluginCall call) {
        MeteoWidgetProvider.saveUnits(getContext(), call.getString("wind", "kt"), call.getString("temp", "C"));
        MeteoWidgetProvider.refreshAll(getContext());
        call.resolve();
    }

    /** Mémorise le lieu puis demande à Android d'ajouter le widget à l'écran d'accueil. */
    @PluginMethod
    public void pin(PluginCall call) {
        Context c = getContext();
        Double lat = call.getDouble("lat"), lon = call.getDouble("lon");
        if (lat != null && lon != null) MeteoWidgetProvider.savePlace(c, call.getString("name", "Lieu"), lat, lon);
        AppWidgetManager m = c.getSystemService(AppWidgetManager.class);
        JSObject r = new JSObject();
        boolean supported = m != null && m.isRequestPinAppWidgetSupported();
        if (supported) m.requestPinAppWidget(new ComponentName(c, MeteoWidgetProvider.class), null, null);
        r.put("supported", supported);
        call.resolve(r);
    }

    /** Lieu demandé par un toucher sur le widget (lancement à froid). */
    @PluginMethod
    public void getLaunchPoint(PluginCall call) {
        Intent i = getActivity() != null ? getActivity().getIntent() : null;
        JSObject o = fromIntent(i);
        if (o != null) { i.removeExtra("w_lat"); i.removeExtra("w_lon"); i.removeExtra("w_name"); }
        call.resolve(o != null ? o : new JSObject());
    }

    /** Appli déjà ouverte : un toucher sur le widget ramène ici avec un nouvel intent. */
    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        JSObject o = fromIntent(intent);
        if (o != null) notifyListeners("widgetOpen", o, true);
    }

    static JSObject fromIntent(Intent i) {
        if (i == null || !i.hasExtra("w_lat")) return null;
        JSObject o = new JSObject();
        o.put("lat", i.getDoubleExtra("w_lat", 0));
        o.put("lon", i.getDoubleExtra("w_lon", 0));
        o.put("name", i.getStringExtra("w_name"));
        return o;
    }
}
