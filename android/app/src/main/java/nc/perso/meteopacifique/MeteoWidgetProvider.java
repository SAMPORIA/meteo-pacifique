package nc.perso.meteopacifique;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.view.View;
import android.widget.RemoteViews;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.time.LocalDate;
import java.time.format.TextStyle;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/** Widget « Météo Pacifique » : température, vent et 4 jours pour un lieu choisi dans l'appli. */
public class MeteoWidgetProvider extends AppWidgetProvider {
    static final String PREFS = "meteo_widget";

    // ------------------------------------------------------------------ état partagé ----

    static SharedPreferences prefs(Context c) { return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE); }

    /** Dernier lieu ouvert dans l'appli : c'est lui qu'un nouveau widget reprend. */
    static void savePlace(Context c, String name, double lat, double lon) {
        prefs(c).edit().putString("last_name", name).putFloat("last_lat", (float) lat).putFloat("last_lon", (float) lon).apply();
    }

    static void saveUnits(Context c, String wind, String temp) {
        prefs(c).edit().putString("u_wind", wind).putString("u_temp", temp).apply();
    }

    /** Relit le cache et redessine tous les widgets, puis recharge les prévisions. */
    static void refreshAll(Context c) {
        AppWidgetManager m = AppWidgetManager.getInstance(c);
        int[] ids = m.getAppWidgetIds(new ComponentName(c, MeteoWidgetProvider.class));
        if (ids == null || ids.length == 0) return;
        Intent i = new Intent(c, MeteoWidgetProvider.class).setAction(AppWidgetManager.ACTION_APPWIDGET_UPDATE)
                .putExtra(AppWidgetManager.EXTRA_APPWIDGET_IDS, ids);
        c.sendBroadcast(i);
    }

    private static void assignPlace(Context c, int id) {
        SharedPreferences p = prefs(c);
        if (p.contains("name_" + id)) return;
        String name = p.getString("last_name", "Nouméa");
        float lat = p.getFloat("last_lat", -22.27f), lon = p.getFloat("last_lon", 166.45f);
        p.edit().putString("name_" + id, name).putFloat("lat_" + id, lat).putFloat("lon_" + id, lon).apply();
    }

    // ------------------------------------------------------------------ cycle de vie ----

    @Override
    public void onUpdate(Context ctx, AppWidgetManager mgr, int[] ids) {
        for (int id : ids) { assignPlace(ctx, id); render(ctx, mgr, id); }
        final PendingResult pr = goAsync();
        final Context app = ctx.getApplicationContext();
        new Thread(() -> {
            try {
                Map<String, String> done = new HashMap<>();
                for (int id : ids) {
                    SharedPreferences p = prefs(app);
                    float lat = p.getFloat("lat_" + id, -22.27f), lon = p.getFloat("lon_" + id, 166.45f);
                    String key = lat + "," + lon;
                    String json = done.get(key);
                    if (json == null) { json = fetch(lat, lon); if (json != null) done.put(key, json); }
                    if (json != null) {
                        p.edit().putString("json_" + id, json).putLong("time_" + id, System.currentTimeMillis()).apply();
                        render(app, AppWidgetManager.getInstance(app), id);
                    }
                }
            } catch (Exception ignored) {
            } finally { pr.finish(); }
        }).start();
    }

    @Override
    public void onAppWidgetOptionsChanged(Context ctx, AppWidgetManager mgr, int id, android.os.Bundle opts) {
        render(ctx, mgr, id);
    }

    @Override
    public void onDeleted(Context ctx, int[] ids) {
        SharedPreferences.Editor e = prefs(ctx).edit();
        for (int id : ids) e.remove("name_" + id).remove("lat_" + id).remove("lon_" + id).remove("json_" + id).remove("time_" + id);
        e.apply();
    }

    // ------------------------------------------------------------------ réseau ----

    /** Prévision GFS d'un point (Open-Meteo, nœuds, heure de Nouméa). */
    static String fetch(double lat, double lon) {
        HttpURLConnection cn = null;
        try {
            String u = String.format(Locale.US,
                "https://api.open-meteo.com/v1/forecast?latitude=%.3f&longitude=%.3f"
                + "&current=temperature_2m,wind_speed_10m,wind_direction_10m,weather_code,is_day"
                + "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,sunrise,sunset"
                + "&wind_speed_unit=kn&timezone=Pacific%%2FNoumea&forecast_days=5&models=gfs_seamless", lat, lon);
            cn = (HttpURLConnection) new URL(u).openConnection();
            cn.setConnectTimeout(6000); cn.setReadTimeout(6000);
            if (cn.getResponseCode() != 200) return null;
            StringBuilder sb = new StringBuilder();
            try (BufferedReader r = new BufferedReader(new InputStreamReader(cn.getInputStream(), "UTF-8"))) {
                String line; while ((line = r.readLine()) != null) sb.append(line);
            }
            new JSONObject(sb.toString()); // valide
            return sb.toString();
        } catch (Exception e) { return null; }
        finally { if (cn != null) cn.disconnect(); }
    }

    // ------------------------------------------------------------------ dessin ----

    static String icon(int code, boolean night) {
        if (code == 0) return night ? "\uD83C\uDF19" : "\u2600\uFE0F";
        if (code == 1) return night ? "\uD83C\uDF19" : "\uD83C\uDF24\uFE0F";
        if (code == 2) return "\u26C5";
        if (code == 3) return "\u2601\uFE0F";
        if (code == 45 || code == 48) return "\uD83C\uDF2B\uFE0F";
        if (code >= 51 && code <= 57) return "\uD83C\uDF26\uFE0F";
        if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return "\uD83C\uDF27\uFE0F";
        if (code >= 95) return "\u26C8\uFE0F";
        return "\u2601\uFE0F";
    }

    private static int temp(double c, String unit) { return (int) Math.round("F".equals(unit) ? c * 9 / 5 + 32 : c); }

    private static String wind(double kt, String unit) {
        if ("kmh".equals(unit)) return Math.round(kt * 1.852) + " km/h";
        if ("ms".equals(unit)) return Math.round(kt * 0.514444) + " m/s";
        return Math.round(kt) + " kt";
    }

    static void render(Context c, AppWidgetManager mgr, int id) {
        SharedPreferences p = prefs(c);
        RemoteViews v = new RemoteViews(c.getPackageName(), R.layout.widget_meteo);
        v.setTextViewText(R.id.w_place, p.getString("name_" + id, "Météo Pacifique"));
        String uw = p.getString("u_wind", "kt"), ut = p.getString("u_temp", "C");
        String json = p.getString("json_" + id, null);
        boolean ok = false;
        if (json != null) {
            try {
                JSONObject o = new JSONObject(json);
                JSONObject cur = o.getJSONObject("current");
                JSONObject d = o.getJSONObject("daily");
                boolean night = cur.optInt("is_day", 1) == 0;
                v.setTextViewText(R.id.w_temp, temp(cur.getDouble("temperature_2m"), ut) + "°");
                v.setTextViewText(R.id.w_icon, icon(cur.optInt("weather_code", 0), night));
                v.setTextViewText(R.id.w_wind, wind(cur.getDouble("wind_speed_10m"), uw));
                v.setFloat(R.id.w_arrow, "setRotation", (float) ((cur.optDouble("wind_direction_10m", 0) + 180) % 360));
                v.setViewVisibility(R.id.w_arrow, View.VISIBLE);
                JSONArray days = d.getJSONArray("time"), mx = d.getJSONArray("temperature_2m_max"),
                        mn = d.getJSONArray("temperature_2m_min"), wc = d.getJSONArray("weather_code");
                int[] lbl = {R.id.d0_lbl, R.id.d1_lbl, R.id.d2_lbl, R.id.d3_lbl};
                int[] ico = {R.id.d0_ico, R.id.d1_ico, R.id.d2_ico, R.id.d3_ico};
                int[] tt = {R.id.d0_tt, R.id.d1_tt, R.id.d2_tt, R.id.d3_tt};
                for (int i = 0; i < 4 && i < days.length(); i++) {
                    String dn = LocalDate.parse(days.getString(i)).getDayOfWeek().getDisplayName(TextStyle.SHORT, Locale.FRENCH);
                    v.setTextViewText(lbl[i], dn.toUpperCase(Locale.FRENCH));
                    v.setTextViewText(ico[i], icon(wc.optInt(i, 3), false));
                    v.setTextViewText(tt[i], temp(mn.getDouble(i), ut) + "°/" + temp(mx.getDouble(i), ut) + "°");
                }
                try {
                    String sr = d.getJSONArray("sunrise").getString(0), ss = d.getJSONArray("sunset").getString(0);
                    v.setTextViewText(R.id.w_sun, "\uD83C\uDF05 " + sr.substring(11, 16) + "\n\uD83C\uDF07 " + ss.substring(11, 16));
                } catch (Exception e) { v.setTextViewText(R.id.w_sun, ""); }
                ok = true;
            } catch (Exception ignored) { }
        }
        if (!ok) {
            v.setTextViewText(R.id.w_temp, "–");
            v.setTextViewText(R.id.w_icon, "");
            v.setTextViewText(R.id.w_wind, "chargement…");
            v.setViewVisibility(R.id.w_arrow, View.INVISIBLE);
        }
        Intent open = new Intent(c, MainActivity.class);
        open.setData(android.net.Uri.parse("meteo://widget/" + id));          // un intent distinct par widget
        open.putExtra("w_lat", (double) p.getFloat("lat_" + id, -22.27f));
        open.putExtra("w_lon", (double) p.getFloat("lon_" + id, 166.45f));
        open.putExtra("w_name", p.getString("name_" + id, "Nouméa"));
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        v.setOnClickPendingIntent(R.id.w_root,
            PendingIntent.getActivity(c, id, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
        mgr.updateAppWidget(id, v);
    }
}
