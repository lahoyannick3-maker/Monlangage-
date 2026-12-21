// Ce script s'execute APRES "npx cap add android" et "npx cap sync android" dans le
// workflow GitHub Actions. Capacitor regenere le dossier android/ a chaque fois, donc
// on ne peut pas modifier ces fichiers a la main une fois pour toutes : on les repatche
// a chaque build.
//
// 1) Ajoute a AndroidManifest.xml l'association des fichiers .mlg (pour que l'app
//    apparaisse dans "Ouvrir avec..." quand on tape sur un .mlg dans un gestionnaire
//    de fichiers / une piece jointe), les permissions notifications/alarme exacte/boot,
//    et la declaration des deux BroadcastReceiver de planifier() (AlarmReceiver, BootReceiver).
// 2) Remplace MainActivity.java par une version qui recupere le contenu du fichier
//    .mlg ouvert et le transmet a l'editeur web via window.chargerFichierExterne(texte),
//    et qui expose planifier()/planifier.annuler() (alarmes systeme) au JS.
// 3) Ecrit AlarmScheduler.java / AlarmReceiver.java / BootReceiver.java (alarmes systeme
//    de planifier() : programmation, re-declenchement hebdomadaire, survie au redemarrage).

const fs = require('fs');
const path = require('path');

const config = JSON.parse(fs.readFileSync('capacitor.config.json', 'utf8'));
const appId = config.appId;

/* ---------- 1) AndroidManifest.xml ---------- */
const manifestPath = path.join('android', 'app', 'src', 'main', 'AndroidManifest.xml');
let manifest = fs.readFileSync(manifestPath, 'utf8');

// Permissions necessaires pour que MainActivity accede directement au stockage
// (listerDossier / ecrireFichier / lireFichier), sans passer par un selecteur systeme.
const permissionsStockage =
`    <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" />
    <uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" />
    <uses-permission android:name="android.permission.MANAGE_EXTERNAL_STORAGE" />
`;
if (!manifest.includes('MANAGE_EXTERNAL_STORAGE')) {
  manifest = manifest.replace('<application', permissionsStockage + '\n    <application');
  console.log('[patch-android] AndroidManifest.xml : permissions de stockage ajoutees.');
}

// Permissions necessaires pour planifier()/planifier.annuler() : alarmes systeme exactes
// (SCHEDULE_EXACT_ALARM pour Android 12-13, USE_EXACT_ALARM pour Android 13+, les deux sont
// sans risque a declarer ensemble), notifications (Android 13+ exige un accord explicite de
// l'utilisateur, demande a l'execution comme la permission stockage), et re-armement des
// alarmes apres un redemarrage du telephone (RECEIVE_BOOT_COMPLETED, cf BootReceiver.java).
const permissionsAlarmes =
`    <uses-permission android:name="android.permission.SCHEDULE_EXACT_ALARM" />
    <uses-permission android:name="android.permission.USE_EXACT_ALARM" />
    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
    <uses-permission android:name="android.permission.RECEIVE_BOOT_COMPLETED" />
`;
if (!manifest.includes('SCHEDULE_EXACT_ALARM')) {
  manifest = manifest.replace('<application', permissionsAlarmes + '\n    <application');
  console.log('[patch-android] AndroidManifest.xml : permissions alarmes/notifications ajoutees.');
}

// Permissions necessaires a MonLangageService (execution en arriere-plan, meme app
// fermee -- cf commentaire complet au-dessus de la declaration <service> plus bas).
const permissionsServiceArrierePlan =
`    <uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_DATA_SYNC" />
`;
if (!manifest.includes('FOREGROUND_SERVICE"')) {
  manifest = manifest.replace('<application', permissionsServiceArrierePlan + '\n    <application');
  console.log('[patch-android] AndroidManifest.xml : permissions service arriere-plan ajoutees.');
}

// PARTIAL_WAKE_LOCK : necessaire pendant l'execution d'un script pour que le CPU
// puisse continuer a executer la WebView meme lorsque l'ecran est eteint ou que
// Android entre en mode Doze. Le verrou n'est acquis que pendant un script actif
// et est relache des que le script termine/est arrete : le service reste donc
// "En veille" sans maintenir inutilement le CPU eveille.
const permissionWakeLock =
`    <uses-permission android:name="android.permission.WAKE_LOCK" />
`;
if (!manifest.includes('android.permission.WAKE_LOCK')) {
  manifest = manifest.replace('<application', permissionWakeLock + '\n    <application');
  console.log('[patch-android] AndroidManifest.xml : permission WAKE_LOCK ajoutee.');
}

// VIBRATE : necessaire pour vibre() (jeu, via navigator.vibrate dans la WebView) et pour
// alerte.vibre() (natif). Permission "normale" : aucun ecran d'autorisation pour l'utilisateur.
const permissionVibrate =
`    <uses-permission android:name="android.permission.VIBRATE" />
`;
if (!manifest.includes('android.permission.VIBRATE')) {
  manifest = manifest.replace('<application', permissionVibrate + '\n    <application');
  console.log('[patch-android] AndroidManifest.xml : permission VIBRATE ajoutee.');
}

// Permissions necessaires pour connexion.disponible()/connexion.type() (ACCESS_NETWORK_STATE,
// permission "normale" sans popup), batterie.niveau()/batterie.encharge() (aucune permission
// requise), et sms.recus()/sms.envoyer() (READ_SMS/SEND_SMS, permissions "dangereuses" :
// popup d'accord explicite demande a l'execution, meme mecanique que POST_NOTIFICATIONS).
const permissionsEtatAutomatisation =
`    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />
    <uses-permission android:name="android.permission.READ_SMS" />
    <uses-permission android:name="android.permission.SEND_SMS" />
    <uses-permission android:name="android.permission.READ_PHONE_STATE" />
`;
if (!manifest.includes('ACCESS_NETWORK_STATE')) {
  manifest = manifest.replace('<application', permissionsEtatAutomatisation + '\n    <application');
  console.log('[patch-android] AndroidManifest.xml : permissions reseau/sms ajoutees.');
}

// INTERNET : necessaire a telechargerTexte(...) (gestionnaire de paquets -- index.json/
// paquet.json/modules .mlg depuis GitHub). Capacitor l'ajoute deja generalement par defaut,
// mais on le declare explicitement plutot que de compter dessus, comme toutes les permissions
// ci-dessus.
const permissionInternet =
`    <uses-permission android:name="android.permission.INTERNET" />
`;
if (!manifest.includes('android.permission.INTERNET"')) {
  manifest = manifest.replace('<application', permissionInternet + '\n    <application');
  console.log('[patch-android] AndroidManifest.xml : permission INTERNET ajoutee.');
}

// Depuis Android 11 (API 30), un package ne "voit" plus les autres apps installees par
// defaut (visibilite des paquets) : PackageManager.getLaunchIntentForPackage("com.whatsapp")
// renvoie null MEME SI WhatsApp est installe, tant que le paquet n'est pas declare ici. Sans
// ca, whatsapp.ouvrir() bascule TOUJOURS sur le repli web (https://www.whatsapp.com/) au lieu
// d'ouvrir l'app. On declare WhatsApp classique + WhatsApp Business.
const queriesWhatsapp =
`    <queries>
        <package android:name="com.whatsapp" />
        <package android:name="com.whatsapp.w4b" />
    </queries>
`;
if (!manifest.includes('<queries>')) {
  manifest = manifest.replace('<application', queriesWhatsapp + '\n    <application');
  console.log('[patch-android] AndroidManifest.xml : bloc <queries> ajoute (visibilite WhatsApp).');
}

const intentFilterMlg =
`        <intent-filter>
            <action android:name="android.intent.action.VIEW" />
            <category android:name="android.intent.category.DEFAULT" />
            <category android:name="android.intent.category.BROWSABLE" />
            <data android:scheme="content" />
            <data android:scheme="file" />
            <data android:mimeType="*/*" />
            <data android:pathPattern=".*\\\\.mlg" />
        </intent-filter>
    </activity>`;

if (!manifest.includes('.mlg')) {
  manifest = manifest.replace('</activity>', intentFilterMlg);
  console.log('[patch-android] AndroidManifest.xml : association .mlg ajoutee.');
} else {
  console.log('[patch-android] AndroidManifest.xml : association .mlg deja presente.');
}

// Declaration des deux BroadcastReceiver de planifier() : AlarmReceiver (recoit le
// declenchement d'une alarme programmee, affiche la notification, se re-programme pour
// l'occurrence suivante) et BootReceiver (re-arme toutes les alarmes sauvegardees apres un
// redemarrage du telephone, car Android efface TOUTES les alarmes AlarmManager au reboot).
const receiversAlarmes =
`        <receiver android:name=".AlarmReceiver" android:exported="false" />
        <receiver android:name=".BootReceiver" android:exported="false">
            <intent-filter>
                <action android:name="android.intent.action.BOOT_COMPLETED" />
            </intent-filter>
        </receiver>
    </application>`;
if (!manifest.includes('.AlarmReceiver')) {
  manifest = manifest.replace('</application>', receiversAlarmes);
  console.log('[patch-android] AndroidManifest.xml : receivers AlarmReceiver/BootReceiver ajoutes.');
}

// MonLangageService : service premier-plan (notification permanente obligatoire des
// Android 8+, comme celle de Termux) qui heberge sa propre WebView headless (jamais
// affichee) chargeant www/index.html, pour executer un script MonLangage independamment
// de MainActivity -- il continue de tourner meme apres fermeture de l'app. Declare
// exported="true" : n'importe quelle app externe (ou un "am startservice" en shell)
// peut lui envoyer une commande ou l'arreter, sur le meme principe que RUN_COMMAND de
// Termux. android:process n'est PAS precise : le service tourne dans le meme processus
// que l'app (obligatoire ici, une WebView Android ne peut etre pilotee que depuis le
// thread principal du processus qui l'a creee).
const serviceArrierePlan =
`        <service
            android:name=".MonLangageService"
            android:exported="true"
            android:foregroundServiceType="dataSync" />
    </application>`;
if (!manifest.includes('.MonLangageService')) {
  manifest = manifest.replace('</application>', serviceArrierePlan);
  console.log('[patch-android] AndroidManifest.xml : service MonLangageService declare.');
}

// ---- Alertes natives (alerte.son / alerte.vibre) : AlerteManager, AlerteService, AlerteStopReceiver ----
// FOREGROUND_SERVICE_MEDIA_PLAYBACK : Android 14 l'exige pour un service premier-plan de type
// "mediaPlayback" (AlerteService, qui garde le processus en vie pendant une alerte autonome).
const permissionAlerteMedia =
`    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK" />
`;
if (!manifest.includes('FOREGROUND_SERVICE_MEDIA_PLAYBACK')) {
  manifest = manifest.replace('<application', permissionAlerteMedia + '\n    <application');
  console.log('[patch-android] AndroidManifest.xml : permission FOREGROUND_SERVICE_MEDIA_PLAYBACK ajoutee.');
}
const composantsAlerte =
`        <service
            android:name=".AlerteService"
            android:exported="false"
            android:foregroundServiceType="mediaPlayback" />
        <receiver android:name=".AlerteStopReceiver" android:exported="false" />
    </application>`;
if (!manifest.includes('.AlerteService')) {
  manifest = manifest.replace('</application>', composantsAlerte);
  console.log('[patch-android] AndroidManifest.xml : AlerteService et AlerteStopReceiver declares.');
}

// FileProvider : necessaire pour partager.fichier() -- Android interdit de partager un
// chemin de fichier direct (file://) avec une autre application depuis Android 7 ; il faut
// passer par un FileProvider qui genere une URI temporaire (content://) avec permission de
// lecture accordee juste a l'app destinataire du partage.
const authoriteFileProvider = appId + '.fileprovider';
const providerFileProvider =
`        <provider
            android:name="androidx.core.content.FileProvider"
            android:authorities="${authoriteFileProvider}"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data
                android:name="android.support.FILE_PROVIDER_PATHS"
                android:resource="@xml/file_paths" />
        </provider>
    </application>`;
if (!manifest.includes('FileProvider')) {
  manifest = manifest.replace('</application>', providerFileProvider);
  console.log('[patch-android] AndroidManifest.xml : FileProvider ajoute (partager.fichier()).');
}

fs.writeFileSync(manifestPath, manifest);

/* ---------- res/xml/file_paths.xml (chemins autorises pour le FileProvider) ---------- */
const filePathsDir = path.join('android', 'app', 'src', 'main', 'res', 'xml');
if (!fs.existsSync(filePathsDir)) fs.mkdirSync(filePathsDir, { recursive: true });
const filePathsPath = path.join(filePathsDir, 'file_paths.xml');
const filePathsContent = `<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
    <external-path name="stockage_externe" path="." />
</paths>
`;
fs.writeFileSync(filePathsPath, filePathsContent);
console.log('[patch-android] res/xml/file_paths.xml : ecrit (partager.fichier()).');

/* ---------- 2) MonLangageBridge.java : implementation native partagee ---------- */
const bridgeDir = path.join('android', 'app', 'src', 'main', 'java', ...appId.split('.'));
fs.mkdirSync(bridgeDir, { recursive: true });
const monLangageBridgeContent = `package ${appId};

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.BroadcastReceiver;
import android.content.Intent;
import android.content.IntentFilter;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.Settings;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import androidx.core.content.FileProvider;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.lang.ref.WeakReference;

// Implementation native UNIQUE partagee entre MainActivity et MonLangageService.
// activity peut etre null lorsque le bridge est utilise par la WebView headless du service.
public class MonLangageBridge {
    // Activity principale actuellement visible. Le service peut ainsi remettre une
    // commande UI a l'editeur lorsqu'il est au premier plan, sans tenter de lancer
    // une Activity depuis un contexte d'arriere-plan. WeakReference evite de retenir
    // l'Activity apres sa destruction.
    private static WeakReference<Activity> activitePrincipale = new WeakReference<>(null);

    public static void definirActivitePrincipale(Activity activity) {
        activitePrincipale = new WeakReference<>(activity);
    }

    public static void effacerActivitePrincipale(Activity activity) {
        Activity actuelle = activitePrincipale.get();
        if (actuelle == activity) activitePrincipale = new WeakReference<>(null);
    }

    protected final Context context;
    protected final Activity activity;

    public MonLangageBridge(Context context, Activity activity) {
        this.context = context.getApplicationContext();
        this.activity = activity;
    }

    // Stockage des cles MLG partage entre l'editeur et la WebView headless.
    // Namespace distinct : ne touche ni aux preferences du service ni aux autres donnees.
    private static final String MLG_KEYS_PREFS = "monlangage_user_keys_v1";
    private static final String MLG_KEYS_PREFIX = "mlg:";
    @JavascriptInterface
    public boolean cleEcrire(String cle, String valeurJson) {
        if (cle == null || valeurJson == null) return false;
        try { return context.getSharedPreferences(MLG_KEYS_PREFS, Context.MODE_PRIVATE)
            .edit().putString(MLG_KEYS_PREFIX + cle, valeurJson).commit(); }
        catch (Exception e) { return false; }
    }
    @JavascriptInterface
    public String cleLire(String cle) {
        if (cle == null) return null;
        try { return context.getSharedPreferences(MLG_KEYS_PREFS, Context.MODE_PRIVATE)
            .getString(MLG_KEYS_PREFIX + cle, null); }
        catch (Exception e) { return null; }
    }
    @JavascriptInterface
    public boolean cleExiste(String cle) { return cleLire(cle) != null; }
    @JavascriptInterface
    public boolean cleSupprimer(String cle) {
        if (cle == null) return false;
        try {
            android.content.SharedPreferences prefs = context.getSharedPreferences(MLG_KEYS_PREFS, Context.MODE_PRIVATE);
            if (!prefs.contains(MLG_KEYS_PREFIX + cle)) return false;
            return prefs.edit().remove(MLG_KEYS_PREFIX + cle).commit();
        } catch (Exception e) { return false; }
    }
    @JavascriptInterface
    public String cleListerJson() {
        try {
            JSONArray noms = new JSONArray();
            java.util.Map<String, ?> toutes = context.getSharedPreferences(MLG_KEYS_PREFS, Context.MODE_PRIVATE).getAll();
            for (String k : toutes.keySet()) if (k.startsWith(MLG_KEYS_PREFIX)) noms.put(k.substring(MLG_KEYS_PREFIX.length()));
            return noms.toString();
        } catch (Exception e) { return "[]"; }
    }

    private void runOnUiThread(Runnable action) {
    if (activity != null) {
        activity.runOnUiThread(action);
    } else {
        new android.os.Handler(
            android.os.Looper.getMainLooper()
        ).post(action);
    }
}
   private boolean ouvrirActiviteOuNotification(Intent intent, String titre) {
        // Cas 1 : bridge directement rattache a MainActivity.
        if (activity != null) {
            activity.runOnUiThread(() -> {
                try {
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    activity.startActivity(intent);
                } catch (Exception ignored) {
                    publierNotificationAction(intent, titre);
                }
            });
            return true;
        }

        // Cas 2 : le script tourne dans la WebView headless du service, mais l'editeur
        // MonLangage est actuellement visible. On utilise l'Activity deja au premier
        // plan afin que whatsapp.ouvrir() appele par RUN puisse ouvrir WhatsApp.
        Activity activiteVisible = activitePrincipale.get();
        if (activiteVisible != null) {
            activiteVisible.runOnUiThread(() -> {
                try {
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    activiteVisible.startActivity(intent);
                } catch (Exception ignored) {
                    publierNotificationAction(intent, titre);
                }
            });
            return true;
        }

        // Cas 3 : aucune interface disponible. Repli non bloquant par notification.
        publierNotificationAction(intent, titre);
        return true;
    }

    private void publierNotificationAction(Intent intent, String titre) {
        try {
            int id = (int) (System.currentTimeMillis() & 0x7fffffff);
            NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            final String canalId = "monlangage_actions";
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                nm.createNotificationChannel(new NotificationChannel(canalId, "Actions MonLangage", NotificationManager.IMPORTANCE_HIGH));
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            PendingIntent pi = PendingIntent.getActivity(context, id, intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(context, canalId) : new Notification.Builder(context);
            b.setContentTitle("MonLangage")
             .setContentText(titre + " — appuyez pour continuer")
             .setSmallIcon(android.R.drawable.ic_dialog_info)
             .setContentIntent(pi)
             .setAutoCancel(true);
            nm.notify(id, b.build());
        } catch (Exception ignored) {
            // Une commande UI ne doit jamais bloquer l'execution du script MLG.
        }
    }


        // Chemin du dossier racine a partir duquel commence la navigation
        // (stockage partage de l'appareil).
        @JavascriptInterface
        public String dossierRacine() {
            return Environment.getExternalStorageDirectory().getAbsolutePath();
        }

        // VRAI si l'app a le droit d'acceder librement au stockage (Android 11+).
        @JavascriptInterface
        public boolean permissionStockageAccordee() {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                return Environment.isExternalStorageManager();
            }
            return true;
        }

        // Ouvre l'ecran systeme ou l'utilisateur accorde "l'acces a tous les fichiers"
        // a l'app (une seule fois necessaire). L'app doit ensuite rouvrir le
        // navigateur de fichiers elle-meme.
        @JavascriptInterface
        public void demanderPermissionStockage() {
            if (activity == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return;
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION);
                    intent.setData(Uri.parse("package:" + context.getPackageName()));
                    activity.startActivity(intent);
                } catch (Exception e) {
                    activity.startActivity(new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION));
                }
            });
        }

        // VRAI si l'app a le droit d'afficher des notifications (Android 13+ : accord
        // explicite requis ; avant : toujours autorise).
        @JavascriptInterface
        public boolean permissionNotificationsAccordee() {
            if (Build.VERSION.SDK_INT >= 33) {
                return context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                    == android.content.pm.PackageManager.PERMISSION_GRANTED;
            }
            return true;
        }

        // Demande la permission de notification a l'utilisateur (boite de dialogue systeme,
        // Android 13+ uniquement -- ne fait rien avant).
        @JavascriptInterface
        public void demanderPermissionNotifications() {
            if (activity == null || Build.VERSION.SDK_INT < 33) return;
            runOnUiThread(() ->
                activity.requestPermissions(new String[] { android.Manifest.permission.POST_NOTIFICATIONS }, 2001)
            );
        }

        // notif.envoyer(message) cote MonLangage : affiche immediatement une notification
        // systeme Android. Renvoie VRAI si Android accepte la notification, FAUX en cas
        // d'erreur. Le clic sur la notification rouvre l'application MonLangage.
        @JavascriptInterface
        public boolean envoyerNotification(String message) {
            try {
                android.app.NotificationManager gestionnaire =
                    (android.app.NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
                if (gestionnaire == null) return false;

                final String canalId = "monlangage_notif";
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    android.app.NotificationChannel canal = new android.app.NotificationChannel(
                        canalId, "Notifications MonLangage", android.app.NotificationManager.IMPORTANCE_DEFAULT);
                    gestionnaire.createNotificationChannel(canal);
                }

                int id = (int) (System.currentTimeMillis() & 0x7fffffff);
                Intent ouvrirApp = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
                android.app.PendingIntent contenuIntent = null;
                if (ouvrirApp != null) {
                    contenuIntent = android.app.PendingIntent.getActivity(
                        context, id, ouvrirApp,
                        android.app.PendingIntent.FLAG_UPDATE_CURRENT | android.app.PendingIntent.FLAG_IMMUTABLE);
                }

                android.app.Notification.Builder constructeur = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
                    ? new android.app.Notification.Builder(context, canalId)
                    : new android.app.Notification.Builder(context);
                constructeur.setContentTitle("MonLangage")
                            .setContentText(message)
                            .setSmallIcon(android.R.drawable.ic_dialog_info)
                            .setAutoCancel(true);
                if (contenuIntent != null) constructeur.setContentIntent(contenuIntent);

                gestionnaire.notify(id, constructeur.build());
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        // VRAI si l'app a le droit de programmer des alarmes EXACTES (Android 12+ : accord
        // requis, ecran systeme dedie ; avant : toujours autorise).
        @JavascriptInterface
        public boolean permissionAlarmeExacteAccordee() {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                android.app.AlarmManager gestionnaireAlarmes =
                    (android.app.AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
                return gestionnaireAlarmes.canScheduleExactAlarms();
            }
            return true;
        }

        // Ouvre l'ecran systeme ou l'utilisateur autorise les alarmes exactes pour l'app
        // (Android 12+ uniquement -- ne fait rien avant).
        @JavascriptInterface
        public void demanderPermissionAlarmeExacte() {
            if (activity == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return;
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM);
                    intent.setData(Uri.parse("package:" + context.getPackageName()));
                    activity.startActivity(intent);
                } catch (Exception ignored) { }
            });
        }

        // planifier(jourSemaine, heure, minute, message) cote MonLangage : programme une
        // alarme systeme (AlarmManager) pour la PROCHAINE occurrence du jour/heure/minute
        // donnes (1=lundi..7=dimanche), qui affichera "message" en notification a ce moment-
        // la, meme si l'app est fermee. Se re-programme automatiquement chaque semaine
        // (AlarmReceiver) et survit a un redemarrage du telephone (BootReceiver). Appeler de
        // nouveau sur le meme jour/heure/minute remplace le message existant.
        @JavascriptInterface
        public void planifierAlarme(int jourSemaine, int heure, int minute, String message) {
            AlarmScheduler.programmer(context, jourSemaine, heure, minute, message);
        }

        // planifier.annuler(jourSemaine, heure, minute) cote MonLangage : annule une alarme
        // programmee par planifierAlarme(...) sur ce meme creneau. Renvoie VRAI si un creneau
        // etait effectivement programme (et a donc ete annule), FAUX sinon.
        @JavascriptInterface
        public boolean annulerAlarme(int jourSemaine, int heure, int minute) {
            return AlarmScheduler.annuler(context, jourSemaine, heure, minute);
        }

        // planifier.liste() cote MonLangage : liste toutes les alarmes actuellement
        // programmees, en JSON.
        @JavascriptInterface
        public String listerAlarmes() {
            return AlarmScheduler.listerJson(context);
        }

        // connexion.disponible() cote MonLangage : VRAI si une connexion internet (wifi ou
        // data mobile) est active ET validee (verifie un vrai acces internet, pas juste
        // "associe a un reseau"). Ne necessite aucune permission a l'execution
        // (ACCESS_NETWORK_STATE est une permission "normale", accordee automatiquement).
        @JavascriptInterface
        public boolean connexionDisponible() {
            android.net.ConnectivityManager gestionnaireReseau =
                (android.net.ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (gestionnaireReseau == null) return false;
            android.net.Network reseauActif = gestionnaireReseau.getActiveNetwork();
            if (reseauActif == null) return false;
            android.net.NetworkCapabilities capacites = gestionnaireReseau.getNetworkCapabilities(reseauActif);
            return capacites != null
                && capacites.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET)
                && capacites.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_VALIDATED);
        }

        // connexion.type() cote MonLangage : "wifi", "mobile", "ethernet", "autre" ou
        // "aucune".
        @JavascriptInterface
        public String connexionType() {
            android.net.ConnectivityManager gestionnaireReseau =
                (android.net.ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (gestionnaireReseau == null) return "aucune";
            android.net.Network reseauActif = gestionnaireReseau.getActiveNetwork();
            if (reseauActif == null) return "aucune";
            android.net.NetworkCapabilities capacites = gestionnaireReseau.getNetworkCapabilities(reseauActif);
            if (capacites == null) return "aucune";
            if (capacites.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI)) return "wifi";
            if (capacites.hasTransport(android.net.NetworkCapabilities.TRANSPORT_CELLULAR)) return "mobile";
            if (capacites.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET)) return "ethernet";
            return "autre";
        }

        // batterie.niveau() cote MonLangage : pourcentage de batterie restant (0-100).
        // Aucune permission requise.
        @JavascriptInterface
        public int batterieNiveau() {
            android.os.BatteryManager gestionnaireBatterie =
                (android.os.BatteryManager) context.getSystemService(Context.BATTERY_SERVICE);
            if (gestionnaireBatterie == null) return -1;
            return gestionnaireBatterie.getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY);
        }

        // batterie.encharge() cote MonLangage : VRAI si le telephone est en train de charger
        // (cable ou sans fil) ou deja completement charge. Aucune permission requise.
        @JavascriptInterface
        public boolean batterieEnCharge() {
            android.content.IntentFilter filtre = new android.content.IntentFilter(Intent.ACTION_BATTERY_CHANGED);
            Intent etatBatterie = context.registerReceiver(null, filtre);
            if (etatBatterie == null) return false;
            int statut = etatBatterie.getIntExtra(android.os.BatteryManager.EXTRA_STATUS, -1);
            return statut == android.os.BatteryManager.BATTERY_STATUS_CHARGING
                || statut == android.os.BatteryManager.BATTERY_STATUS_FULL;
        }

        // VRAI si l'app a le droit de lire les SMS recus (Android : accord explicite
        // requis, popup systeme).
        @JavascriptInterface
        public boolean permissionSmsLectureAccordee() {
            return context.checkSelfPermission(android.Manifest.permission.READ_SMS)
                == android.content.pm.PackageManager.PERMISSION_GRANTED;
        }

        // Demande la permission de lecture des SMS a l'utilisateur (boite de dialogue
        // systeme).
        @JavascriptInterface
        public void demanderPermissionSmsLecture() {
            if (activity == null) return;
            runOnUiThread(() ->
                activity.requestPermissions(new String[] { android.Manifest.permission.READ_SMS }, 2002)
            );
        }

        // VRAI si l'app a le droit d'envoyer des SMS (accord explicite requis, popup
        // systeme).
        @JavascriptInterface
        public boolean permissionSmsEnvoiAccordee() {
            return context.checkSelfPermission(android.Manifest.permission.SEND_SMS)
                == android.content.pm.PackageManager.PERMISSION_GRANTED;
        }

        // Demande la permission d'envoi de SMS a l'utilisateur (boite de dialogue systeme).
        @JavascriptInterface
        public void demanderPermissionSmsEnvoi() {
            if (activity == null) return;
            runOnUiThread(() ->
                activity.requestPermissions(new String[] { android.Manifest.permission.SEND_SMS }, 2003)
            );
        }

        // sms.recus(depuisSecondes) cote MonLangage : SMS recus dans la boite de reception
        // au cours des "depuisSecondes" dernieres secondes, en JSON :
        // [{"numero":"...","message":"...","date":epochMillis}, ...], plus recent en premier.
        // "[]" si aucun ou en cas d'erreur (permission refusee entre-temps, par exemple).
        @JavascriptInterface
        public String smsRecus(long depuisSecondes) {
            long seuil = System.currentTimeMillis() - (depuisSecondes * 1000L);
            JSONArray tableau = new JSONArray();
            android.net.Uri uriBoite = android.provider.Telephony.Sms.Inbox.CONTENT_URI;
            String[] colonnes = {
                android.provider.Telephony.Sms.ADDRESS,
                android.provider.Telephony.Sms.BODY,
                android.provider.Telephony.Sms.DATE
            };
            String selection = android.provider.Telephony.Sms.DATE + " >= ?";
            String[] argsSelection = { String.valueOf(seuil) };
            String tri = android.provider.Telephony.Sms.DATE + " DESC";
            try (android.database.Cursor curseur = context.getContentResolver().query(
                    uriBoite, colonnes, selection, argsSelection, tri)) {
                if (curseur != null) {
                    int iAdresse = curseur.getColumnIndex(android.provider.Telephony.Sms.ADDRESS);
                    int iCorps = curseur.getColumnIndex(android.provider.Telephony.Sms.BODY);
                    int iDate = curseur.getColumnIndex(android.provider.Telephony.Sms.DATE);
                    while (curseur.moveToNext()) {
                        try {
                            JSONObject o = new JSONObject();
                            o.put("numero", curseur.getString(iAdresse));
                            o.put("message", curseur.getString(iCorps));
                            o.put("date", curseur.getLong(iDate));
                            tableau.put(o);
                        } catch (Exception ignoree) { }
                    }
                }
            } catch (Exception e) {
                return "[]";
            }
            return tableau.toString();
        }

        // VRAI si l'app a le droit de lire l'etat du telephone (necessaire uniquement pour
        // choisir explicitement une SIM avec sms.envoyer(numero, message, sim)).
        @JavascriptInterface
        public boolean permissionTelephoneAccordee() {
            return context.checkSelfPermission(android.Manifest.permission.READ_PHONE_STATE)
                == android.content.pm.PackageManager.PERMISSION_GRANTED;
        }

        // Demande la permission de lecture d'etat telephone (boite de dialogue systeme).
        @JavascriptInterface
        public void demanderPermissionTelephone() {
            if (activity == null) return;
            runOnUiThread(() ->
                activity.requestPermissions(new String[] { android.Manifest.permission.READ_PHONE_STATE }, 2004)
            );
        }

        // sms.envoyer(numero, message, sim) cote MonLangage : envoie un SMS et attend la
        // confirmation REELLE d'envoi (broadcast systeme SMS_SENT, pas seulement le fait
        // qu'Android ait accepte la demande). Renvoie VRAI seulement si CHAQUE partie du
        // message (les messages longs sont decoupes en plusieurs parties SMS, reassemblees
        // en un seul message chez le destinataire) a ete confirmee envoyee par le systeme.
        // Attend au maximum 15 secondes ; au-dela, considere l'envoi comme un echec (reseau
        // injoignable, par exemple).
        @JavascriptInterface
        public boolean envoyerSms(String numero, String message, int sim) {
            BroadcastReceiver recepteur = null;
            try {
                android.telephony.SmsManager gestionnaireSms;
                if (sim == 1 || sim == 2) {
                    if (!permissionTelephoneAccordee()) return false;
                    android.telephony.SubscriptionManager subscriptions =
                        (android.telephony.SubscriptionManager) context.getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE);
                    if (subscriptions == null) return false;
                    android.telephony.SubscriptionInfo info =
                        subscriptions.getActiveSubscriptionInfoForSimSlotIndex(sim - 1);
                    if (info == null) return false;
                    gestionnaireSms = android.telephony.SmsManager.getSmsManagerForSubscriptionId(info.getSubscriptionId());
                } else {
                    gestionnaireSms = android.telephony.SmsManager.getDefault();
                }

                ArrayList<String> parties = gestionnaireSms.divideMessage(message);
                int nbParties = Math.max(parties.size(), 1);
                String action = "${appId}.SMS_ENVOYE_" + System.nanoTime();

                CountDownLatch verrou = new CountDownLatch(nbParties);
                AtomicInteger echecs = new AtomicInteger(0);
                recepteur = new BroadcastReceiver() {
                    @Override
                    public void onReceive(Context context, Intent intent) {
                        if (getResultCode() != Activity.RESULT_OK) echecs.incrementAndGet();
                        verrou.countDown();
                    }
                };
                if (Build.VERSION.SDK_INT >= 33) {
                    // Le broadcast SMS_SENT est emis par le processus telephonie systeme (pas
                    // par MonLangage lui-meme) : RECEIVER_NOT_EXPORTED le bloquerait (l'appel
                    // repond alors toujours FAUX apres le delai de 15s, meme si le SMS est
                    // reellement parti chez le destinataire). Il faut RECEIVER_EXPORTED ici.
                    context.registerReceiver(recepteur, new IntentFilter(action), Context.RECEIVER_EXPORTED);
                } else {
                    context.registerReceiver(recepteur, new IntentFilter(action));
                }

                if (parties.size() > 1) {
                    ArrayList<PendingIntent> intentsEnvoi = new ArrayList<>();
                    for (int i = 0; i < parties.size(); i++) {
                        intentsEnvoi.add(PendingIntent.getBroadcast(context, i,
                            new Intent(action), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
                    }
                    gestionnaireSms.sendMultipartTextMessage(numero, null, parties, intentsEnvoi, null);
                } else {
                    PendingIntent intentEnvoi = PendingIntent.getBroadcast(context, 0,
                        new Intent(action), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                    gestionnaireSms.sendTextMessage(numero, null, message, intentEnvoi, null);
                }

                boolean toutRecu = verrou.await(15, TimeUnit.SECONDS);
                return toutRecu && echecs.get() == 0;
            } catch (Exception e) {
                return false;
            } finally {
                if (recepteur != null) {
                    try { context.unregisterReceiver(recepteur); } catch (Exception ignoree) { }
                }
            }
        }

        // whatsapp.ouvrir(numero, message) cote MonLangage : ouvre WhatsApp (ou le
        // navigateur si l'app n'est pas installee) sur la conversation avec ce numero, texte
        // deja rempli dans le champ de saisie -- l'utilisateur doit lui-meme appuyer sur
        // Envoyer, Android n'autorise pas une app tierce a envoyer un message a la place de
        // l'utilisateur dans une autre app. numero : n'importe quel format, les caracteres
        // non numeriques (espaces, +, tirets) sont retires automatiquement -- garder
        // l'indicatif pays (ex: 33612345678 pour la France, sans le 0 initial).
        @JavascriptInterface
        public void ouvrirWhatsapp() {
            Intent intent = context.getPackageManager().getLaunchIntentForPackage("com.whatsapp");
            if (intent == null) {
                intent = new Intent(Intent.ACTION_VIEW, Uri.parse("https://www.whatsapp.com/"));
            }
            ouvrirActiviteOuNotification(intent, "Ouvrir WhatsApp");
        }

        @JavascriptInterface
        public void ouvrirWhatsapp(String numero, String message) {
            String numeroPropre = numero.replaceAll("[^0-9]", "");
            String url = "https://wa.me/" + numeroPropre + "?text=" + Uri.encode(message);
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            ouvrirActiviteOuNotification(intent, "Ouvrir WhatsApp");
        }

        // messenger.ouvrir(destinataire, message) cote MonLangage : meme principe que
        // whatsapp.ouvrir(...), mais pour Messenger (Facebook). ATTENTION : destinataire est
        // un NOM D'UTILISATEUR Facebook (pas un numero de telephone -- Messenger n'identifie
        // pas les gens par numero comme WhatsApp).
        @JavascriptInterface
        public void ouvrirMessenger(String destinataire, String message) {
            String url = "https://m.me/" + Uri.encode(destinataire) + "?text=" + Uri.encode(message);
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            ouvrirActiviteOuNotification(intent, "Ouvrir Messenger");
        }

        // partager.fichier(chemin) cote MonLangage : ouvre le selecteur de partage standard
        // Android (Bluetooth, email, Drive, n'importe quelle app acceptant un fichier -- PAS
        // specifique a une messagerie) pour ce fichier. Renvoie FAUX si le fichier n'existe
        // pas (rien n'est ouvert dans ce cas), VRAI si le selecteur a ete ouvert (n'indique
        // pas que le partage a ete complete, juste que le selecteur s'est ouvert).
        @JavascriptInterface
        public boolean partagerFichier(String cheminComplet) {
            try {
                File fichier = new File(cheminComplet);
                if (!fichier.exists() || !fichier.isFile()) return false;
                android.net.Uri uriFichier = FileProvider.getUriForFile(
                    context, context.getPackageName() + ".fileprovider", fichier);
                String type = context.getContentResolver().getType(uriFichier);
                if (type == null) {
                    String extension = MimeTypeMap.getFileExtensionFromUrl(fichier.getAbsolutePath());
                    type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension);
                }
                if (type == null) type = "*/*";
                Intent intent = new Intent(Intent.ACTION_SEND);
                intent.setType(type);
                intent.putExtra(Intent.EXTRA_STREAM, uriFichier);
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                ouvrirActiviteOuNotification(Intent.createChooser(intent, null), "Partager le fichier");
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        // taille.fichier(chemin) cote MonLangage : taille du fichier en OCTETS. -1 si le
        // fichier n'existe pas.
        // date.fichier(chemin) : date de derniere modification en millisecondes. -1 si le
        // fichier n'existe pas.
        @JavascriptInterface
        public long dateFichier(String cheminComplet) {
            try {
                File fichier = new File(cheminComplet);
                if (!fichier.exists() || !fichier.isFile()) return -1;
                return fichier.lastModified();
            } catch (Exception e) {
                return -1;
            }
        }

        // infoFichier(chemin) : "taille/date" (octets/millisecondes) en UN seul appel et le minimum
        // d'acces au stockage, ou "" si le fichier n'existe pas. Sert a savoir si un fichier a change
        // sans le relire (zone.imageCharger).
        @JavascriptInterface
        public String infoFichier(String cheminComplet) {
            try {
                File fichier = new File(cheminComplet);
                long date = fichier.lastModified(); // 0 si le fichier n'existe pas
                if (date == 0) return "";
                return fichier.length() + "/" + date;
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public long tailleFichier(String cheminComplet) {
            try {
                File fichier = new File(cheminComplet);
                if (!fichier.exists() || !fichier.isFile()) return -1;
                return fichier.length();
            } catch (Exception e) {
                return -1;
            }
        }

        // Liste le contenu d'un dossier : [{"nom":"...", "dossier":true/false}, ...],
        // dossiers d'abord puis ordre alphabetique. [] si illisible/inexistant.
        @JavascriptInterface
        public String listerDossier(String chemin) {
            try {
                File dossier = new File(chemin);
                File[] elements = dossier.listFiles();
                JSONArray tableau = new JSONArray();
                if (elements != null) {
                    Arrays.sort(elements, (a, b) -> {
                        if (a.isDirectory() != b.isDirectory()) return a.isDirectory() ? -1 : 1;
                        return a.getName().compareToIgnoreCase(b.getName());
                    });
                    for (File f : elements) {
                        if (f.isHidden()) continue;
                        JSONObject o = new JSONObject();
                        o.put("nom", f.getName());
                        o.put("dossier", f.isDirectory());
                        tableau.put(o);
                    }
                }
                return tableau.toString();
            } catch (Exception e) {
                return "[]";
            }
        }

        // Ecrit directement le contenu texte a l'emplacement demande (creation des
        // dossiers manquants si besoin). Renvoie VRAI en cas de succes.
        @JavascriptInterface
        public boolean ecrireFichier(String cheminComplet, String contenu) {
            try {
                File fichier = new File(cheminComplet);
                File parent = fichier.getParentFile();
                if (parent != null && !parent.exists()) parent.mkdirs();
                try (FileOutputStream sortie = new FileOutputStream(fichier)) {
                    sortie.write(contenu.getBytes(StandardCharsets.UTF_8));
                }
                return true;
            } catch (Exception e) {
                e.printStackTrace();
                return false;
            }
        }

        // Ecrit des OCTETS (donnees recues en base64) : images PNG/JPEG de trac.enregistre et
        // feuille.enregistre. Cree les dossiers manquants. Renvoie VRAI en cas de succes.
        @JavascriptInterface
        public boolean ecrireFichierOctets(String cheminComplet, String base64) {
            try {
                byte[] octets = android.util.Base64.decode(base64, android.util.Base64.DEFAULT);
                File fichier = new File(cheminComplet);
                File parent = fichier.getParentFile();
                if (parent != null && !parent.exists()) parent.mkdirs();
                try (FileOutputStream sortie = new FileOutputStream(fichier)) {
                    sortie.write(octets);
                }
                return true;
            } catch (Exception | OutOfMemoryError e) {
                e.printStackTrace();
                return false;
            }
        }

        // Ajoute des OCTETS (donnees recues en base64) a la FIN d'un fichier DEJA existant (ajout.fichier avec des
        // octets). Renvoie VRAI en cas de succes, FAUX si le fichier n'existe pas ou en cas d'echec.
        @JavascriptInterface
        public boolean ajouterFichierOctets(String cheminComplet, String base64) {
            try {
                File fichier = new File(cheminComplet);
                if (!fichier.isFile()) return false;
                byte[] octets = android.util.Base64.decode(base64, android.util.Base64.DEFAULT);
                try (FileOutputStream sortie = new FileOutputStream(fichier, true)) {
                    sortie.write(octets);
                }
                return true;
            } catch (Exception | OutOfMemoryError e) {
                e.printStackTrace();
                return false;
            }
        }

        // Ecrit des OCTETS (donnees recues en base64) a une POSITION d'un fichier DEJA existant, en ECRASANT les octets
        // presents et en etendant le fichier si on depasse la fin (flux.fichier en mode lecture_ecriture, avec
        // flux.vaEcrire). position = decalage a partir de 0 ; elle ne peut pas depasser la taille actuelle du fichier
        // (pas de trou). Renvoie VRAI en cas de succes, FAUX sinon (fichier absent, position invalide, echec).
        @JavascriptInterface
        public boolean ecrireFichierOctetsPosition(String cheminComplet, double position, String base64) {
            try {
                File fichier = new File(cheminComplet);
                if (!fichier.isFile()) return false;
                long p = (long) position;
                if (p < 0 || p > fichier.length()) return false;
                byte[] octets = android.util.Base64.decode(base64, android.util.Base64.DEFAULT);
                try (java.io.RandomAccessFile acces = new java.io.RandomAccessFile(fichier, "rw")) {
                    acces.seek(p);
                    acces.write(octets);
                }
                return true;
            } catch (Exception | OutOfMemoryError e) {
                e.printStackTrace();
                return false;
            }
        }

        // Lit des OCTETS tels quels (lire.fichier avec octets~VRAI) : debut = decalage a partir de 0, longueur = nombre
        // d'octets (-1 = jusqu'a la fin). Renvoie le morceau en base64 ("" si debut est apres la fin du fichier), ou
        // null en cas d'echec (fichier introuvable, ou plus de 16 Mo d'un coup : lire par morceaux).
        @JavascriptInterface
        public String lireFichierOctets(String cheminComplet, double debut, double longueur) {
            try {
                File fichier = new File(cheminComplet);
                if (!fichier.isFile()) return null;
                long taille = fichier.length();
                long d = (long) debut;
                if (d >= taille) return "";
                long restant = taille - d;
                long n = longueur < 0 ? restant : Math.min(restant, (long) longueur);
                if (n > 16L * 1024L * 1024L) return null;
                byte[] tampon = new byte[(int) n];
                try (java.io.RandomAccessFile acces = new java.io.RandomAccessFile(fichier, "r")) {
                    acces.seek(d);
                    acces.readFully(tampon);
                }
                return android.util.Base64.encodeToString(tampon, android.util.Base64.NO_WRAP);
            } catch (Exception | OutOfMemoryError e) {
                e.printStackTrace();
                return null;
            }
        }

        // ---- Zip progressif (ouvrir.zip / creer.entrer.zip / ajout.entrer.zip / ecrire.contenu / abandon.zip) ----
        // Chaque methode renvoie "OK", "OK:valeur" ou "ERR:message" (voir MonLangageZip). Les donnees arrivent par
        // morceaux de 1 Mo en base64 : l'archive n'est JAMAIS construite en memoire.
        @JavascriptInterface
        public String zipOuvrir(String chemin, boolean compress, boolean ecra, String modpas) {
            return MonLangageZip.ouvrir(chemin, compress, ecra, modpas);
        }

        @JavascriptInterface
        public String zipEntrer(int id, String nom, int compress, double tailleConnue, boolean reserveZip64) {
            return MonLangageZip.entrer(id, nom, compress, tailleConnue, reserveZip64);
        }

        @JavascriptInterface
        public String zipEcrire(int id, String base64) {
            try {
                byte[] octets = android.util.Base64.decode(base64, android.util.Base64.DEFAULT);
                return MonLangageZip.ecrire(id, octets);
            } catch (Exception | OutOfMemoryError e) {
                return "ERR:donnees illisibles : " + e.getMessage();
            }
        }

        @JavascriptInterface
        public String zipEcrireTexte(int id, String texte) {
            return MonLangageZip.ecrireTexte(id, texte);
        }

        @JavascriptInterface
        public String zipFinEntree(int id) {
            return MonLangageZip.finEntree(id);
        }

        @JavascriptInterface
        public String zipAjouterFichier(int id, String nom, String source, int compress) {
            return MonLangageZip.ajouterFichier(id, nom, source, compress);
        }

        @JavascriptInterface
        public String zipAjouterFichierDebut(int id, String nom, String source, int compress) {
            return MonLangageZip.ajouterFichierDebut(id, nom, source, compress);
        }

        @JavascriptInterface
        public String zipAjouterFichierPas(int id, int maxOctets) {
            return MonLangageZip.ajouterFichierPas(id, maxOctets);
        }

        // ---- Lecture zip de gros fichiers (liste.zip / lire.entrer.zip(chemin, nom) / extrait.entrer.zip) : voir MonLangageZipLecture ----
        @JavascriptInterface
        public String zipListe(String chemin, double offset, double fin, int max) {
            return MonLangageZipLecture.liste(chemin, offset, fin, max);
        }

        @JavascriptInterface
        public String zipLireInfo(String chemin, String nom, String modpas) {
            return MonLangageZipLecture.info(chemin, nom, modpas);
        }

        @JavascriptInterface
        public String zipLire(String chemin, String nom, double debut0, int longueur, String modpas) {
            try {
                byte[] octets = MonLangageZipLecture.lireOctets(chemin, nom, debut0, longueur, modpas);
                return "OK:" + android.util.Base64.encodeToString(octets, android.util.Base64.NO_WRAP);
            } catch (Exception | OutOfMemoryError e) {
                return "ERR:" + e.getMessage();
            }
        }

        @JavascriptInterface
        public String zipLireFermer() {
            return MonLangageZipLecture.fermer();
        }

        @JavascriptInterface
        public String zipExtraireDebut(String chemin, String nom, String destination, boolean ecra, String modpas) {
            return MonLangageZipLecture.extraireDebut(chemin, nom, destination, ecra, modpas);
        }

        @JavascriptInterface
        public String zipExtrairePas(int maxOctets) {
            return MonLangageZipLecture.extrairePas(maxOctets);
        }

        @JavascriptInterface
        public String zipExtraireAbandon() {
            return MonLangageZipLecture.extraireAbandon();
        }

        @JavascriptInterface
        public String zipFinaliser(int id) {
            return MonLangageZip.finaliser(id);
        }

        @JavascriptInterface
        public String zipAbandonner(int id) {
            return MonLangageZip.abandonner(id);
        }

        // VRAI si un fichier (pas un dossier) existe deja a cet emplacement. Utilise par
        // fichier.existe(...) et par ecrire.fichier(..., ecra~FAUX) pour eviter d'ecraser
        // un fichier existant sans que le codeur l'ait explicitement demande.
        @JavascriptInterface
        public boolean existeFichier(String cheminComplet) {
            try {
                File fichier = new File(cheminComplet);
                return fichier.exists() && fichier.isFile();
            } catch (Exception e) {
                return false;
            }
        }

        // VRAI si un DOSSIER (pas un fichier) existe a cet emplacement. Utilise par dossier.existe(...).
        @JavascriptInterface
        public boolean existeDossier(String cheminComplet) {
            try {
                File dossier = new File(cheminComplet);
                return dossier.exists() && dossier.isDirectory();
            } catch (Exception e) {
                return false;
            }
        }

        // Supprime un fichier (pas un dossier) a cet emplacement. Renvoie VRAI en cas de
        // succes (ou si le fichier n'existait deja pas). Utilise par supri.fichier(...).
        @JavascriptInterface
        public boolean supprimerFichier(String cheminComplet) {
            try {
                File fichier = new File(cheminComplet);
                if (!fichier.exists()) return true;
                if (fichier.isDirectory()) return false;
                return fichier.delete();
            } catch (Exception e) {
                return false;
            }
        }

        // Cree un dossier (et ses dossiers parents manquants). Renvoie "CREE", "EXISTE_DOSSIER" (un dossier est deja la),
        // "EXISTE_FICHIER" (un fichier occupe l'emplacement) ou "ECHEC". Ne supprime et ne modifie JAMAIS rien.
        // Utilise par creer.dossier(...).
        @JavascriptInterface
        public String creerDossier(String cheminComplet) {
            try {
                File dossier = new File(cheminComplet);
                if (dossier.isDirectory()) return "EXISTE_DOSSIER";
                if (dossier.exists()) return "EXISTE_FICHIER";
                return dossier.mkdirs() ? "CREE" : "ECHEC";
            } catch (Exception e) {
                e.printStackTrace();
                return "ECHEC";
            }
        }

        // Chemins que supprimerDossier(...) refuse TOUJOURS, meme avec tout = true : la racine du stockage et ses parents, ses
        // dossiers standards (Documents, Download, DCIM...), le dossier Android, et tout ce qui est hors du stockage partage.
        // Le chemin est d'abord rendu canonique (resout .. et les liens symboliques) pour qu'on ne puisse pas contourner la protection.
        private boolean cheminDossierProtege(File dossier) {
            try {
                String r = android.os.Environment.getExternalStorageDirectory().getCanonicalFile().getPath();
                String c = dossier.getCanonicalPath();
                if (c.equals("/") || c.equals(r)) return true;
                if (!c.startsWith(r + "/")) return true;
                String reste = c.substring(r.length() + 1);
                int barre = reste.indexOf('/');
                String premier = barre < 0 ? reste : reste.substring(0, barre);
                if (premier.equalsIgnoreCase("Android")) return true;
                if (barre < 0) {
                    String[] standards = {"Documents", "Download", "Downloads", "DCIM", "Pictures", "Music", "Movies", "Alarms",
                            "Notifications", "Podcasts", "Ringtones", "Audiobooks", "Recordings"};
                    for (String nom : standards) if (premier.equalsIgnoreCase(nom)) return true;
                }
                return false;
            } catch (Exception e) {
                return true;
            }
        }

        // Supprime un fichier ou un dossier et tout son contenu. Un lien symbolique est supprime lui-meme, jamais suivi.
        private boolean supprimerRecursif(File f) {
            try {
                boolean lien = !f.getCanonicalFile().equals(f.getAbsoluteFile());
                if (f.isDirectory() && !lien) {
                    File[] enfants = f.listFiles();
                    if (enfants != null) {
                        for (File enfant : enfants) {
                            if (!supprimerRecursif(enfant)) return false;
                        }
                    }
                }
                return f.delete();
            } catch (Exception e) {
                return false;
            }
        }

        // Supprime un DOSSIER. Renvoie "SUPPRIME", "ABSENT" (il n'existait pas), "NON_VIDE" (il contient quelque chose et tout = false),
        // "EXISTE_FICHIER" (c'est un fichier : refuse), "PROTEGE" (chemin sensible : refuse) ou "ECHEC". Utilise par supri.dossier(...).
        @JavascriptInterface
        public String supprimerDossier(String cheminComplet, boolean tout) {
            try {
                File dossier = new File(cheminComplet).getCanonicalFile();
                if (cheminDossierProtege(dossier)) return "PROTEGE";
                if (!dossier.exists()) return "ABSENT";
                if (!dossier.isDirectory()) return "EXISTE_FICHIER";
                File[] contenu = dossier.listFiles();
                if (!tout && contenu != null && contenu.length > 0) return "NON_VIDE";
                return supprimerRecursif(dossier) ? "SUPPRIME" : "ECHEC";
            } catch (Exception e) {
                e.printStackTrace();
                return "ECHEC";
            }
        }

        // Lit un fichier texte directement depuis le stockage. null si echec.
        @JavascriptInterface
        public String lireFichier(String cheminComplet) {
            try {
                StringBuilder contenu = new StringBuilder();
                try (BufferedReader lecteur = new BufferedReader(new InputStreamReader(
                        new FileInputStream(new File(cheminComplet)), StandardCharsets.UTF_8))) {
                    String ligne;
                    boolean premiere = true;
                    while ((ligne = lecteur.readLine()) != null) {
                        if (!premiere) contenu.append("\\n");
                        contenu.append(ligne);
                        premiere = false;
                    }
                }
                return contenu.toString();
            } catch (Exception e) {
                return null;
            }
        }

        // Lecture EXACTE reservee a l'EDITEUR (texte UTF-8 tel qu'il est dans le fichier, dernier retour a la ligne
        // compris). lireFichier ci-dessus, utilise par la commande lire.fichier du langage, reste inchange : l'editeur
        // et le moteur MLG sont deux univers separes. null si le fichier est illisible.
        @JavascriptInterface
        public String lireFichierEditeur(String cheminComplet) {
            try (FileInputStream flux = new FileInputStream(new File(cheminComplet))) {
                java.io.ByteArrayOutputStream sortie = new java.io.ByteArrayOutputStream();
                byte[] tampon = new byte[8192];
                int lus;
                while ((lus = flux.read(tampon)) != -1) sortie.write(tampon, 0, lus);
                return new String(sortie.toByteArray(), StandardCharsets.UTF_8);
            } catch (Exception | OutOfMemoryError e) {
                return null;
            }
        }

        // ===================== Telechargement (gestionnaire de paquets) =====================
        // Recupere le contenu texte (UTF-8) d'une URL https -- index.json/paquet.json/modules
        // .mlg depuis le depot GitHub des paquets. Volontairement en Java plutot que fetch()
        // cote JS : la console (origine https://localhost, via le Bridge Capacitor) et le
        // service en arriere-plan (origine file://, WebView headless independante) peuvent se
        // comporter differemment vis-a-vis de CORS -- un appel reseau Java direct se comporte
        // pareil dans les deux cas, sans cette incertitude.
        // https uniquement (jamais http en clair). null si echec (reseau, timeout, code HTTP
        // different de 200, URL invalide) -- jamais d'exception qui remonterait telle quelle.
        @JavascriptInterface
        public String telechargerTexte(String urlTexte) {
            HttpURLConnection connexion = null;
            try {
                URL url = new URL(urlTexte);
                if (!"https".equals(url.getProtocol())) return null;
                connexion = (HttpURLConnection) url.openConnection();
                connexion.setRequestMethod("GET");
                connexion.setConnectTimeout(15000);
                connexion.setReadTimeout(15000);
                connexion.setInstanceFollowRedirects(true);
                int code = connexion.getResponseCode();
                if (code != 200) return null;
                StringBuilder contenu = new StringBuilder();
                try (BufferedReader lecteur = new BufferedReader(new InputStreamReader(
                        connexion.getInputStream(), StandardCharsets.UTF_8))) {
                    String ligne;
                    boolean premiere = true;
                    while ((ligne = lecteur.readLine()) != null) {
                        if (!premiere) contenu.append("\\n");
                        contenu.append(ligne);
                        premiere = false;
                    }
                }
                return contenu.toString();
            } catch (Exception e) {
                return null;
            } finally {
                if (connexion != null) connexion.disconnect();
            }
        }

        // ===================== Publication de paquets (depot GitHub) =====================
        // Le jeton GitHub est range dans les preferences PRIVEES de l'app (jamais visible, jamais
        // renvoye au JS : aucune methode ne le lit). Seules trois requetes sont possibles (GET, PUT,
        // DELETE), uniquement vers api.github.com et uniquement sous le depot des paquets.
        private static final String DEPOT_PREFS = "monlangage_depot_v1";
        private static final String DEPOT_CLE_JETON = "jeton";
        private static final String DEPOT_API_BASE = "/repos/lahoyannick3-maker/Paquets_Monlangage-";

        @JavascriptInterface
        public boolean depotJetonEcrire(String jeton) {
            if (jeton == null) return false;
            String propre = jeton.trim();
            if (propre.isEmpty() || propre.length() > 500 || !propre.matches("[A-Za-z0-9_-]+")) return false;
            try {
                return context.getSharedPreferences(DEPOT_PREFS, Context.MODE_PRIVATE)
                    .edit().putString(DEPOT_CLE_JETON, propre).commit();
            } catch (Exception e) { return false; }
        }

        @JavascriptInterface
        public boolean depotJetonExiste() {
            try {
                return context.getSharedPreferences(DEPOT_PREFS, Context.MODE_PRIVATE)
                    .getString(DEPOT_CLE_JETON, null) != null;
            } catch (Exception e) { return false; }
        }

        @JavascriptInterface
        public boolean depotJetonEffacer() {
            try {
                return context.getSharedPreferences(DEPOT_PREFS, Context.MODE_PRIVATE)
                    .edit().remove(DEPOT_CLE_JETON).commit();
            } catch (Exception e) { return false; }
        }

        // Reponse reseau uniforme : {"code":<HTTP, 0 si pas de reponse>,"texte":"<corps>","erreur":"<type>"}.
        // erreur : "" (aucune), "hors_ligne", "delai", "ssl", "protocole", "refuse", "autre".
        private String reponseReseau(int code, String texte, String erreur) {
            try {
                JSONObject o = new JSONObject();
                o.put("code", code);
                o.put("texte", texte == null ? "" : texte);
                o.put("erreur", erreur == null ? "" : erreur);
                return o.toString();
            } catch (Exception e) {
                return "{\\"code\\":0,\\"texte\\":\\"\\",\\"erreur\\":\\"autre\\"}";
            }
        }

        private String classerErreurReseau(Exception e) {
            if (e instanceof java.net.UnknownHostException
                    || e instanceof java.net.ConnectException
                    || e instanceof java.net.NoRouteToHostException) return "hors_ligne";
            if (e instanceof java.net.SocketTimeoutException) return "delai";
            if (e instanceof javax.net.ssl.SSLException) return "ssl";
            if (e instanceof java.net.ProtocolException) return "protocole";
            return "autre";
        }

        private String lireFlux(java.io.InputStream flux) throws java.io.IOException {
            if (flux == null) return "";
            java.io.ByteArrayOutputStream tampon = new java.io.ByteArrayOutputStream();
            byte[] morceau = new byte[8192];
            int n;
            while ((n = flux.read(morceau)) > 0) tampon.write(morceau, 0, n);
            flux.close();
            return new String(tampon.toByteArray(), StandardCharsets.UTF_8);
        }

        // Requete vers l'API GitHub (bloquante). Utilisee par depotRequete (repli) et par la version
        // asynchrone reseauLancerDepot.
        private String depotRequeteSync(String methode, String cheminApi, String corpsJson) {
            HttpURLConnection connexion = null;
            try {
                if (!"GET".equals(methode) && !"PUT".equals(methode) && !"DELETE".equals(methode)) {
                    return reponseReseau(0, "Methode non autorisee", "refuse");
                }
                if (cheminApi == null || cheminApi.contains("..")
                        || !(cheminApi.equals(DEPOT_API_BASE) || cheminApi.startsWith(DEPOT_API_BASE + "/"))) {
                    return reponseReseau(0, "Chemin non autorise", "refuse");
                }
                String jeton = context.getSharedPreferences(DEPOT_PREFS, Context.MODE_PRIVATE)
                    .getString(DEPOT_CLE_JETON, null);
                if (jeton == null) return reponseReseau(0, "Aucun jeton enregistre", "refuse");
                URL url = new URL("https://api.github.com" + cheminApi);
                connexion = (HttpURLConnection) url.openConnection();
                connexion.setRequestMethod(methode);
                connexion.setConnectTimeout(15000);
                connexion.setReadTimeout(30000);
                connexion.setRequestProperty("Authorization", "Bearer " + jeton);
                connexion.setRequestProperty("Accept", "application/vnd.github+json");
                connexion.setRequestProperty("X-GitHub-Api-Version", "2022-11-28");
                connexion.setRequestProperty("User-Agent", "MonLangage");
                if (!"GET".equals(methode)) {
                    byte[] corps = (corpsJson == null || corpsJson.isEmpty() ? "{}" : corpsJson).getBytes(StandardCharsets.UTF_8);
                    connexion.setDoOutput(true);
                    connexion.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                    connexion.setFixedLengthStreamingMode(corps.length);
                    try (java.io.OutputStream sortie = connexion.getOutputStream()) {
                        sortie.write(corps);
                    }
                }
                int code = connexion.getResponseCode();
                String texte = lireFlux(code >= 400 ? connexion.getErrorStream() : connexion.getInputStream());
                return reponseReseau(code, texte, "");
            } catch (Exception e) {
                return reponseReseau(0, e.getClass().getSimpleName(), classerErreurReseau(e));
            } finally {
                if (connexion != null) connexion.disconnect();
            }
        }

        // Telechargement d'un texte https (bloquant), avec le detail de l'echec (voir reponseReseau).
        private String telechargerDetailSync(String urlTexte) {
            HttpURLConnection connexion = null;
            try {
                URL url = new URL(urlTexte);
                if (!"https".equals(url.getProtocol())) return reponseReseau(0, "https obligatoire", "refuse");
                connexion = (HttpURLConnection) url.openConnection();
                connexion.setRequestMethod("GET");
                connexion.setConnectTimeout(15000);
                connexion.setReadTimeout(15000);
                connexion.setInstanceFollowRedirects(true);
                int code = connexion.getResponseCode();
                String texte = code == 200 ? lireFlux(connexion.getInputStream()) : "";
                return reponseReseau(code, texte, "");
            } catch (Exception e) {
                return reponseReseau(0, e.getClass().getSimpleName(), classerErreurReseau(e));
            } finally {
                if (connexion != null) connexion.disconnect();
            }
        }

        @JavascriptInterface
        public String depotRequete(String methode, String cheminApi, String corpsJson) {
            return depotRequeteSync(methode, cheminApi, corpsJson);
        }

        // ---- Version ASYNCHRONE : le JS lance une requete (reponse immediate : un numero) puis
        // interroge reseauResultat(numero) toutes les ~40 ms. Pendant l'attente l'ecran reste vivant
        // (messages « en cours » visibles, bouton Stop utilisable) au lieu de geler sur un appel
        // bloquant. reseauResultat renvoie null tant que la reponse n'est pas arrivee.
        private static final java.util.concurrent.ExecutorService RESEAU_POOL =
            java.util.concurrent.Executors.newFixedThreadPool(2);
        private static final java.util.concurrent.ConcurrentHashMap<Integer, String> RESEAU_RESULTATS =
            new java.util.concurrent.ConcurrentHashMap<>();
        private static final java.util.Set<Integer> RESEAU_ABANDONNES =
            java.util.concurrent.ConcurrentHashMap.newKeySet();
        private static final AtomicInteger RESEAU_COMPTEUR = new AtomicInteger(0);

        private void reseauStocker(int id, String resultat) {
            if (RESEAU_ABANDONNES.remove(id)) return;
            RESEAU_RESULTATS.put(id, resultat);
        }

        @JavascriptInterface
        public int reseauLancerTelechargement(final String urlTexte) {
            final int id = RESEAU_COMPTEUR.incrementAndGet();
            RESEAU_POOL.execute(() -> reseauStocker(id, telechargerDetailSync(urlTexte)));
            return id;
        }

        @JavascriptInterface
        public int reseauLancerDepot(final String methode, final String cheminApi, final String corpsJson) {
            final int id = RESEAU_COMPTEUR.incrementAndGet();
            RESEAU_POOL.execute(() -> reseauStocker(id, depotRequeteSync(methode, cheminApi, corpsJson)));
            return id;
        }

        @JavascriptInterface
        public String reseauResultat(int id) {
            return RESEAU_RESULTATS.remove(id);
        }

        @JavascriptInterface
        public void reseauAbandonner(int id) {
            if (RESEAU_RESULTATS.remove(id) == null) RESEAU_ABANDONNES.add(id);
        }

        // ===================== web.requete : requete HTTP en VRAI flux =====================
        // Tout est NON BLOQUANT (comme reseauLancer... plus haut) : webOuvrir lance la requete dans un fil et rend un
        // numero ; le JS interroge ensuite webEtat (entetes), webLire (corps recu, par morceaux) et, pour ENVOYER un flux,
        // webEnvoyer / webFinEnvoi. Le delai (delaiMs) est un delai SANS RIEN RECEVOIR : connexion et chaque lecture.
        // Reponses (texte) : "A" = pas encore ; "H:<json>" = entetes recus ; "D:<base64>" = des octets ; "F" = fin du corps ;
        // "E:<CODE>|<detail>" = echec, CODE etant un code d'erreur MLG (PAS_DE_CONNEXION, HOTE_INTROUVABLE, CONNEXION_REFUSEE,
        // CERTIFICAT_INVALIDE, URL_INVALIDE, TROP_DE_REDIRECTIONS, DELAI_DEPASSE, COUPE, PERMISSION_REFUSEE).
        // Contre-pression : au plus ~1 Mo en attente dans chaque sens (le fil de lecture ralentit si le JS lit moins vite).
        private static class WebReq {
            volatile boolean ferme = false;
            volatile boolean entetesRecus = false;
            volatile String entetes = null;
            volatile String erreur = null;
            volatile boolean fin = false;
            volatile HttpURLConnection connexion = null;
            final java.util.concurrent.LinkedBlockingQueue<byte[]> recu = new java.util.concurrent.LinkedBlockingQueue<>();
            final AtomicInteger recuOctets = new AtomicInteger(0);
            final java.util.concurrent.LinkedBlockingQueue<byte[]> aEnvoyer = new java.util.concurrent.LinkedBlockingQueue<>();
            final AtomicInteger aEnvoyerOctets = new AtomicInteger(0);
        }
        private static final byte[] WEB_FIN_ENVOI = new byte[0];
        private static final int WEB_TAMPON_MAX = 1024 * 1024;
        private static final java.util.concurrent.ConcurrentHashMap<Integer, WebReq> WEB_REQUETES =
            new java.util.concurrent.ConcurrentHashMap<>();
        private static final java.util.concurrent.ExecutorService WEB_POOL =
            java.util.concurrent.Executors.newCachedThreadPool();
        private static final AtomicInteger WEB_COMPTEUR = new AtomicInteger(0);

        private boolean webReseauDisponible() {
            try {
                android.net.ConnectivityManager cm = (android.net.ConnectivityManager)
                    context.getSystemService(Context.CONNECTIVITY_SERVICE);
                android.net.NetworkInfo ni = cm.getActiveNetworkInfo();
                return ni != null && ni.isConnected();
            } catch (Exception e) {
                return true; // permission ACCESS_NETWORK_STATE absente : on ne sait pas, on ne conclut pas "pas de connexion"
            }
        }

        private String webCode(Exception e, boolean apresEntetes) {
            String m = e.getMessage() == null ? "" : e.getMessage();
            if (m.contains("Cleartext")) return "PERMISSION_REFUSEE";
            if (e instanceof java.net.SocketTimeoutException) return "DELAI_DEPASSE";
            if (apresEntetes) return "COUPE";
            if (e instanceof java.net.UnknownHostException) return webReseauDisponible() ? "HOTE_INTROUVABLE" : "PAS_DE_CONNEXION";
            if (e instanceof java.net.NoRouteToHostException) return "PAS_DE_CONNEXION";
            if (e instanceof java.net.ConnectException) {
                if (m.contains("unreachable") || m.contains("ENETUNREACH")) return "PAS_DE_CONNEXION";
                return "CONNEXION_REFUSEE";
            }
            if (e instanceof javax.net.ssl.SSLException) return "CERTIFICAT_INVALIDE";
            if (e instanceof java.net.ProtocolException
                    && (m.contains("Too many follow-up") || m.contains("redirected too many"))) return "TROP_DE_REDIRECTIONS";
            if (e instanceof java.net.MalformedURLException) return "URL_INVALIDE";
            return webReseauDisponible() ? "CONNEXION_REFUSEE" : "PAS_DE_CONNEXION";
        }

        private void webEchec(WebReq r, String code, String detail) {
            String d = detail == null ? "" : detail.replace((char) 10, ' ').replace((char) 13, ' ');
            if (r.erreur == null) r.erreur = code + "|" + d;
        }

        private void webExecuter(WebReq r, String optionsJson) {
            HttpURLConnection c = null;
            try {
                JSONObject o = new JSONObject(optionsJson);
                URL url;
                try {
                    url = new URL(o.getString("url"));
                } catch (java.net.MalformedURLException e) {
                    webEchec(r, "URL_INVALIDE", e.getMessage());
                    return;
                }
                String proto = url.getProtocol();
                if (!"http".equals(proto) && !"https".equals(proto)) {
                    webEchec(r, "URL_INVALIDE", "protocole non pris en charge : " + proto);
                    return;
                }
                c = (HttpURLConnection) url.openConnection();
                r.connexion = c;
                String empreinte = o.optString("empreinte", "");
                if (empreinte.length() > 0 && c instanceof javax.net.ssl.HttpsURLConnection) {
                    javax.net.ssl.HttpsURLConnection hc = (javax.net.ssl.HttpsURLConnection) c;
                    hc.setSSLSocketFactory(fabriqueEmpreinte(empreinte));
                    hc.setHostnameVerifier(new javax.net.ssl.HostnameVerifier() {
                        public boolean verify(String h, javax.net.ssl.SSLSession sess) { return true; }
                    });
                }
                int delai = o.optInt("delaiMs", 30000);
                c.setConnectTimeout(delai);
                c.setReadTimeout(delai);
                c.setInstanceFollowRedirects(o.optBoolean("suivre", true));
                String methode = o.optString("methode", "GET");
                try {
                    c.setRequestMethod(methode);
                } catch (java.net.ProtocolException e) {
                    // PATCH n'est pas accepte par HttpURLConnection : on tente de forcer le nom de la methode
                    boolean ok = false;
                    try {
                        java.lang.reflect.Field champ = HttpURLConnection.class.getDeclaredField("method");
                        champ.setAccessible(true);
                        champ.set(c, methode);
                        ok = true;
                        try {
                            java.lang.reflect.Field delegue = c.getClass().getDeclaredField("delegate");
                            delegue.setAccessible(true);
                            Object d = delegue.get(c);
                            if (d != null) {
                                java.lang.reflect.Field champ2 = HttpURLConnection.class.getDeclaredField("method");
                                champ2.setAccessible(true);
                                champ2.set(d, methode);
                            }
                        } catch (Exception ignore) { }
                    } catch (Exception ignore) { }
                    if (!ok) {
                        webEchec(r, "CONNEXION_REFUSEE", "la methode " + methode + " n'est pas prise en charge sur cet appareil");
                        return;
                    }
                }
                JSONObject ents = o.optJSONObject("entetes");
                if (ents != null) {
                    java.util.Iterator<String> noms = ents.keys();
                    while (noms.hasNext()) {
                        String nom = noms.next();
                        c.setRequestProperty(nom, ents.optString(nom, ""));
                    }
                }
                String corpsB64 = o.has("corpsB64") ? o.getString("corpsB64") : null;
                boolean corpsFlux = o.optBoolean("corpsFlux", false);
                if (corpsB64 != null || corpsFlux) {
                    c.setDoOutput(true);
                    byte[] corps = corpsB64 != null ? android.util.Base64.decode(corpsB64, android.util.Base64.DEFAULT) : null;
                    if (corps != null) c.setFixedLengthStreamingMode(corps.length);
                    else c.setChunkedStreamingMode(16384);
                    try (java.io.OutputStream sortie = c.getOutputStream()) {
                        if (corps != null) {
                            sortie.write(corps);
                        } else {
                            for (;;) {
                                if (r.ferme) return;
                                byte[] b = r.aEnvoyer.poll(200, TimeUnit.MILLISECONDS);
                                if (b == null) continue;
                                if (b == WEB_FIN_ENVOI) break;
                                r.aEnvoyerOctets.addAndGet(-b.length);
                                sortie.write(b);
                            }
                        }
                    }
                }
                int statut = c.getResponseCode();
                JSONObject entetes = new JSONObject();
                JSONObject champs = new JSONObject();
                for (java.util.Map.Entry<String, java.util.List<String>> e : c.getHeaderFields().entrySet()) {
                    if (e.getKey() == null) continue;
                    StringBuilder valeur = new StringBuilder();
                    for (String v : e.getValue()) {
                        if (valeur.length() > 0) valeur.append(", ");
                        valeur.append(v);
                    }
                    champs.put(e.getKey().toLowerCase(java.util.Locale.ROOT), valeur.toString());
                }
                entetes.put("statut", statut);
                entetes.put("entetes", champs);
                r.entetes = entetes.toString();
                r.entetesRecus = true;
                java.io.InputStream entree = statut >= 400 ? c.getErrorStream() : c.getInputStream();
                if (entree != null) {
                    byte[] tampon = new byte[16384];
                    int n;
                    while (!r.ferme && (n = entree.read(tampon)) != -1) {
                        if (n == 0) continue;
                        while (!r.ferme && r.recuOctets.get() > WEB_TAMPON_MAX) Thread.sleep(5);
                        if (r.ferme) break;
                        r.recu.add(Arrays.copyOf(tampon, n));
                        r.recuOctets.addAndGet(n);
                    }
                    try { entree.close(); } catch (Exception ignore) { }
                }
                r.fin = true;
            } catch (Exception e) {
                if (!r.ferme) webEchec(r, webCode(e, r.entetesRecus), e.getMessage());
            } finally {
                if (c != null) {
                    try { c.disconnect(); } catch (Exception ignore) { }
                }
            }
        }

        @JavascriptInterface
        public int webOuvrir(final String optionsJson) {
            final int id = WEB_COMPTEUR.incrementAndGet();
            final WebReq r = new WebReq();
            WEB_REQUETES.put(id, r);
            WEB_POOL.execute(() -> webExecuter(r, optionsJson));
            return id;
        }

        @JavascriptInterface
        public String webEtat(int id) {
            WebReq r = WEB_REQUETES.get(id);
            if (r == null) return "E:COUPE|requete deja fermee";
            if (r.entetesRecus) return "H:" + r.entetes;
            String e = r.erreur;
            if (e != null) return "E:" + e;
            return "A";
        }

        @JavascriptInterface
        public String webLire(int id, int max) {
            WebReq r = WEB_REQUETES.get(id);
            if (r == null) return "E:COUPE|requete deja fermee";
            boolean fini = r.fin; // lu AVANT la file : si fini est vrai, tous les morceaux y sont deja
            String err = r.erreur;
            java.io.ByteArrayOutputStream sortie = new java.io.ByteArrayOutputStream();
            while (sortie.size() < max) {
                byte[] b = r.recu.poll();
                if (b == null) break;
                r.recuOctets.addAndGet(-b.length);
                sortie.write(b, 0, b.length);
            }
            if (sortie.size() > 0) return "D:" + android.util.Base64.encodeToString(sortie.toByteArray(), android.util.Base64.NO_WRAP);
            if (err != null) return "E:" + err;
            if (fini) return "F";
            return "A";
        }

        // 1 = octets acceptes ; 0 = trop d'octets en attente (reessayer plus tard) ; -1 = requete fermee ou en echec (voir webEtat)
        @JavascriptInterface
        public int webEnvoyer(int id, String base64) {
            WebReq r = WEB_REQUETES.get(id);
            if (r == null || r.ferme || r.erreur != null) return -1;
            if (r.aEnvoyerOctets.get() > WEB_TAMPON_MAX) return 0;
            byte[] b = android.util.Base64.decode(base64, android.util.Base64.DEFAULT);
            r.aEnvoyerOctets.addAndGet(b.length);
            r.aEnvoyer.add(b);
            return 1;
        }

        @JavascriptInterface
        public void webFinEnvoi(int id) {
            WebReq r = WEB_REQUETES.get(id);
            if (r != null) r.aEnvoyer.add(WEB_FIN_ENVOI);
        }

        @JavascriptInterface
        public void webFermer(int id) {
            final WebReq r = WEB_REQUETES.remove(id);
            if (r == null) return;
            r.ferme = true;
            final HttpURLConnection c = r.connexion;
            if (c != null) WEB_POOL.execute(() -> {
                try { c.disconnect(); } catch (Exception ignore) { }
            });
        }

        // ===================== reseau.* : connexions TCP (client et serveur) =====================
        // Meme principe que web.requete : tout est NON BLOQUANT. Une connexion a un fil qui LIT (file de morceaux recus,
        // ~1 Mo au plus en attente) et un fil qui ECRIT (file d'octets a envoyer). Le JS interroge connEtat / connLire et
        // pousse avec connEnvoyer. Reponses : connEtat = "A" (connexion en cours) | "P:<adresse>|<port>" (prete, machine distante)
        // | "E:<CODE>|<detail>" ; connLire = "A" | "D:<base64>" | "F" (le correspondant a ferme) | "E:<CODE>|<detail>".
        private static class Conn {
            volatile boolean ferme = false;
            volatile boolean pret = false;
            volatile boolean fin = false;
            volatile boolean lireFerme = false;
            volatile String erreur = null;
            volatile java.net.Socket socket = null;
            volatile String distant = "";
            final java.util.concurrent.LinkedBlockingQueue<byte[]> recu = new java.util.concurrent.LinkedBlockingQueue<>();
            final AtomicInteger recuOctets = new AtomicInteger(0);
            final java.util.concurrent.LinkedBlockingQueue<byte[]> aEnvoyer = new java.util.concurrent.LinkedBlockingQueue<>();
            final AtomicInteger aEnvoyerOctets = new AtomicInteger(0);
        }
        private static class Ecout {
            volatile boolean ferme = false;
            volatile boolean tls = false;
            final AtomicInteger negociations = new AtomicInteger(0);
            java.net.ServerSocket serveur;
            int port;
            final java.util.concurrent.LinkedBlockingQueue<java.net.Socket> attente = new java.util.concurrent.LinkedBlockingQueue<>();
        }
        private static final java.util.concurrent.ConcurrentHashMap<Integer, Conn> CONNEXIONS = new java.util.concurrent.ConcurrentHashMap<>();
        private static final java.util.concurrent.ConcurrentHashMap<Integer, Ecout> ECOUTEURS = new java.util.concurrent.ConcurrentHashMap<>();
        private static final AtomicInteger CONN_COMPTEUR = new AtomicInteger(0);

        private void connDemarrerFils(final Conn c) {
            final java.net.Socket s = c.socket;
            try {
                s.setSoTimeout(0);
                s.setTcpNoDelay(true);
                c.distant = s.getInetAddress().getHostAddress() + "|" + s.getPort();
            } catch (Exception ignore) { }
            c.pret = true;
            // fil d'ECRITURE
            WEB_POOL.execute(() -> {
                try {
                    java.io.OutputStream sortie = s.getOutputStream();
                    for (;;) {
                        if (c.ferme) return;
                        byte[] b = c.aEnvoyer.poll(200, TimeUnit.MILLISECONDS);
                        if (b == null) continue;
                        if (b == WEB_FIN_ENVOI) {
                            sortie.flush();
                            try { s.shutdownOutput(); } catch (Exception ignore) { }
                            return;
                        }
                        c.aEnvoyerOctets.addAndGet(-b.length);
                        sortie.write(b);
                        sortie.flush();
                    }
                } catch (Exception e) {
                    if (!c.ferme && c.erreur == null) c.erreur = "COUPE|" + String.valueOf(e.getMessage()).replace((char) 10, ' ');
                }
            });
            // fil de LECTURE (celui-ci)
            WEB_POOL.execute(() -> {
                try {
                    java.io.InputStream entree = s.getInputStream();
                    byte[] tampon = new byte[16384];
                    int n;
                    while (!c.ferme && (n = entree.read(tampon)) != -1) {
                        if (n == 0 || c.lireFerme) continue; // lecture fermee : les octets recus sont jetes
                        while (!c.ferme && c.recuOctets.get() > WEB_TAMPON_MAX) Thread.sleep(5);
                        if (c.ferme) break;
                        c.recu.add(Arrays.copyOf(tampon, n));
                        c.recuOctets.addAndGet(n);
                    }
                    c.fin = true;
                } catch (Exception e) {
                    if (!c.ferme && !c.lireFerme && c.erreur == null) c.erreur = "COUPE|" + String.valueOf(e.getMessage()).replace((char) 10, ' ');
                    if (c.lireFerme) c.fin = true;
                }
            });
        }

        @JavascriptInterface
        public int connConnecter(final String hote, final int port, final boolean tls, final int delaiMs) {
            final int id = CONN_COMPTEUR.incrementAndGet();
            final Conn c = new Conn();
            CONNEXIONS.put(id, c);
            WEB_POOL.execute(() -> {
                try {
                    java.net.Socket s = new java.net.Socket();
                    c.socket = s;
                    s.connect(new java.net.InetSocketAddress(hote, port), delaiMs);
                    if (c.ferme) { try { s.close(); } catch (Exception ignore) { } return; }
                    if (tls) {
                        s.setSoTimeout(delaiMs); // delai de la negociation du chiffrement
                        javax.net.ssl.SSLSocket ss = (javax.net.ssl.SSLSocket)
                            ((javax.net.ssl.SSLSocketFactory) javax.net.ssl.SSLSocketFactory.getDefault()).createSocket(s, hote, port, true);
                        ss.startHandshake();
                        // verification du nom du serveur avec les certificats d'Android (jamais d'exception acceptee)
                        if (!javax.net.ssl.HttpsURLConnection.getDefaultHostnameVerifier().verify(hote, ss.getSession()))
                            throw new javax.net.ssl.SSLPeerUnverifiedException("le certificat ne correspond pas au nom " + hote);
                        c.socket = ss;
                    }
                    connDemarrerFils(c);
                } catch (Exception e) {
                    if (!c.ferme && c.erreur == null) {
                        String d = e.getMessage() == null ? "" : e.getMessage().replace((char) 10, ' ');
                        c.erreur = webCode(e, false) + "|" + d;
                    }
                }
            });
            return id;
        }

        @JavascriptInterface
        public String connEtat(int id) {
            Conn c = CONNEXIONS.get(id);
            if (c == null) return "E:COUPE|connexion deja fermee";
            String e = c.erreur;
            if (e != null) return "E:" + e;
            if (c.pret) return "P:" + c.distant;
            return "A";
        }

        @JavascriptInterface
        public String connLire(int id, int max) {
            Conn c = CONNEXIONS.get(id);
            if (c == null) return "E:COUPE|connexion deja fermee";
            boolean fini = c.fin; // lu AVANT la file (voir webLire)
            String err = c.erreur;
            java.io.ByteArrayOutputStream sortie = new java.io.ByteArrayOutputStream();
            while (sortie.size() < max) {
                byte[] b = c.recu.poll();
                if (b == null) break;
                c.recuOctets.addAndGet(-b.length);
                sortie.write(b, 0, b.length);
            }
            if (sortie.size() > 0) return "D:" + android.util.Base64.encodeToString(sortie.toByteArray(), android.util.Base64.NO_WRAP);
            if (err != null) return "E:" + err;
            if (fini) return "F";
            return "A";
        }

        // 1 = octets acceptes ; 0 = trop d'octets en attente ; -1 = connexion fermee ou en echec (voir connEtat / connLire)
        @JavascriptInterface
        public int connEnvoyer(int id, String base64) {
            Conn c = CONNEXIONS.get(id);
            if (c == null || c.ferme || c.erreur != null) return -1;
            if (c.aEnvoyerOctets.get() > WEB_TAMPON_MAX) return 0;
            byte[] b = android.util.Base64.decode(base64, android.util.Base64.DEFAULT);
            c.aEnvoyerOctets.addAndGet(b.length);
            c.aEnvoyer.add(b);
            return 1;
        }

        // Ferme seulement l'ECRITURE : les octets deja en attente partent, puis le correspondant voit la fin (shutdownOutput)
        @JavascriptInterface
        public void connFermerEcrire(int id) {
            Conn c = CONNEXIONS.get(id);
            if (c != null) c.aEnvoyer.add(WEB_FIN_ENVOI);
        }

        // Ferme seulement la LECTURE : les octets qui arrivent encore sont jetes
        @JavascriptInterface
        public void connFermerLire(int id) {
            final Conn c = CONNEXIONS.get(id);
            if (c == null) return;
            c.lireFerme = true;
            c.recu.clear();
            c.recuOctets.set(0);
        }

        @JavascriptInterface
        public void connFermer(int id) {
            final Conn c = CONNEXIONS.remove(id);
            if (c == null) return;
            c.ferme = true;
            final java.net.Socket s = c.socket;
            if (s != null) WEB_POOL.execute(() -> {
                try { s.close(); } catch (Exception ignore) { }
            });
        }

        // "O:<id>:<port reel>" ou "E:<CODE>|<detail>" ; toutes = accepter aussi les appareils du Wi-Fi (sinon : le telephone seulement)
        @JavascriptInterface
        public String reseauEcouter(int port, boolean toutes) {
            return ecouterAvec(port, toutes, null);
        }

        // ctx = null : serveur en clair ; sinon serveur TLS (chaque client negocie son chiffrement en 10 s maximum avant d'etre accepte)
        private String ecouterAvec(int port, boolean toutes, javax.net.ssl.SSLContext ctx) {
            try {
                final Ecout e = new Ecout();
                e.tls = ctx != null;
                e.serveur = ctx != null ? ctx.getServerSocketFactory().createServerSocket() : new java.net.ServerSocket();
                e.serveur.setReuseAddress(true);
                java.net.InetAddress adr = toutes ? null : java.net.InetAddress.getByName("127.0.0.1");
                e.serveur.bind(new java.net.InetSocketAddress(adr, port), 50);
                e.port = e.serveur.getLocalPort();
                final int id = CONN_COMPTEUR.incrementAndGet();
                ECOUTEURS.put(id, e);
                WEB_POOL.execute(() -> {
                    while (!e.ferme) {
                        try {
                            if (e.attente.size() >= 32) { Thread.sleep(20); continue; }
                            final java.net.Socket nouveau = e.serveur.accept();
                            if (!e.tls) {
                                e.attente.add(nouveau);
                            } else if (e.negociations.get() >= 16) {
                                try { nouveau.close(); } catch (Exception ignore) { } // trop de negociations en meme temps
                            } else {
                                e.negociations.incrementAndGet();
                                WEB_POOL.execute(() -> {
                                    try {
                                        nouveau.setSoTimeout(10000);
                                        ((javax.net.ssl.SSLSocket) nouveau).startHandshake();
                                        nouveau.setSoTimeout(0);
                                        if (e.ferme) nouveau.close(); else e.attente.add(nouveau);
                                    } catch (Exception ex2) {
                                        try { nouveau.close(); } catch (Exception ignore) { } // negociation ratee : client ecarte
                                    } finally {
                                        e.negociations.decrementAndGet();
                                    }
                                });
                            }
                        } catch (Exception ex) {
                            if (e.ferme) return;
                            try { Thread.sleep(50); } catch (Exception ignore) { }
                        }
                    }
                });
                return "O:" + id + ":" + e.port;
            } catch (Exception ex) {
                String m = ex.getMessage() == null ? "" : ex.getMessage();
                String code = (m.contains("Permission") || m.contains("EACCES")) ? "PERMISSION_REFUSEE" : "PORT_OCCUPE";
                return "E:" + code + "|" + m.replace((char) 10, ' ');
            }
        }

        // "C:<id connexion>" (un client est arrive) | "A" (personne pour l'instant) | "E:<CODE>|<detail>"
        @JavascriptInterface
        public String reseauAccepter(int idEcouteur) {
            Ecout e = ECOUTEURS.get(idEcouteur);
            if (e == null || e.ferme) return "E:COUPE|ecouteur ferme";
            java.net.Socket s = e.attente.poll();
            if (s == null) return "A";
            int id = CONN_COMPTEUR.incrementAndGet();
            Conn c = new Conn();
            c.socket = s;
            CONNEXIONS.put(id, c);
            connDemarrerFils(c);
            return "C:" + id;
        }

        @JavascriptInterface
        public void reseauFermerEcouteur(int idEcouteur) {
            final Ecout e = ECOUTEURS.remove(idEcouteur);
            if (e == null) return;
            e.ferme = true;
            WEB_POOL.execute(() -> {
                try { e.serveur.close(); } catch (Exception ignore) { }
                java.net.Socket s;
                while ((s = e.attente.poll()) != null) { // clients arrives mais jamais acceptes par le script
                    try { s.close(); } catch (Exception ignore) { }
                }
            });
        }

        // Adresse IPv4 du telephone sur le Wi-Fi (texte vide s'il n'y en a pas)
        @JavascriptInterface
        public String reseauAdresseWifi() {
            try {
                String meilleure = "";
                java.util.Enumeration<java.net.NetworkInterface> it = java.net.NetworkInterface.getNetworkInterfaces();
                while (it != null && it.hasMoreElements()) {
                    java.net.NetworkInterface ni = it.nextElement();
                    if (!ni.isUp() || ni.isLoopback()) continue;
                    java.util.Enumeration<java.net.InetAddress> ad = ni.getInetAddresses();
                    while (ad.hasMoreElements()) {
                        java.net.InetAddress a = ad.nextElement();
                        if (a instanceof java.net.Inet4Address && !a.isLoopbackAddress() && a.isSiteLocalAddress()) {
                            if (ni.getName().startsWith("wlan")) return a.getHostAddress();
                            if (meilleure.isEmpty()) meilleure = a.getHostAddress();
                        }
                    }
                }
                return meilleure;
            } catch (Exception e) {
                return "";
            }
        }

        // ===================== Certificats et chiffrement du serveur (TLS) =====================
        // Un certificat (cle privee + certificat public) est garde ICI, dans un trousseau PKCS12 en memoire, sous un numero : le script MLG
        // ne voit jamais la cle privee. Le JS fabrique la cle et le certificat (WebCrypto) puis les confie a certImporter.
        private static final java.util.concurrent.ConcurrentHashMap<Integer, java.security.KeyStore> CERTIFICATS =
            new java.util.concurrent.ConcurrentHashMap<>();
        private static final AtomicInteger CERT_COMPTEUR = new AtomicInteger(0);
        private static final char[] CERT_MDP_INTERNE = "mlg".toCharArray();

        private static String hexSha256(byte[] octets) throws Exception {
            byte[] h = java.security.MessageDigest.getInstance("SHA-256").digest(octets);
            StringBuilder sb = new StringBuilder();
            for (byte b : h) sb.append(String.format("%02x", b & 0xff));
            return sb.toString();
        }

        private static String certErreur(Exception e) {
            String m = e.getMessage() == null ? e.toString() : e.getMessage();
            m = m.replace((char) 10, ' ');
            if (e instanceof java.io.FileNotFoundException) return "E:FICHIER_INTROUVABLE|" + m;
            if (m.contains("mac invalid") || m.contains("password") || m.contains("Mac verify") || m.contains("wrong")) return "E:DECHIFFREMENT_ECHOUE|" + m;
            return "E:CERTIFICAT_INVALIDE|" + m;
        }

        // pkcs8B64 = cle privee EC (PKCS#8), derB64 = certificat X.509 (DER) ; rend "O:<numero>" ou "E:<CODE>|<detail>"
        @JavascriptInterface
        public String certImporter(String pkcs8B64, String derB64) {
            try {
                byte[] pk = android.util.Base64.decode(pkcs8B64, android.util.Base64.DEFAULT);
                byte[] der = android.util.Base64.decode(derB64, android.util.Base64.DEFAULT);
                java.security.cert.Certificate cert = java.security.cert.CertificateFactory.getInstance("X.509")
                    .generateCertificate(new java.io.ByteArrayInputStream(der));
                java.security.PrivateKey cle = java.security.KeyFactory.getInstance("EC")
                    .generatePrivate(new java.security.spec.PKCS8EncodedKeySpec(pk));
                java.security.KeyStore ks = java.security.KeyStore.getInstance("PKCS12");
                ks.load(null, null);
                ks.setKeyEntry("serveur", cle, CERT_MDP_INTERNE, new java.security.cert.Certificate[] { cert });
                int id = CERT_COMPTEUR.incrementAndGet();
                CERTIFICATS.put(id, ks);
                return "O:" + id;
            } catch (Exception e) {
                return certErreur(e);
            }
        }

        // Range le certificat dans un fichier PKCS12 protege par le mot de passe ; rend "O" ou "E:<CODE>|<detail>"
        @JavascriptInterface
        public String certSauver(int id, String cheminComplet, String motdepasse) {
            try {
                java.security.KeyStore ks = CERTIFICATS.get(id);
                if (ks == null) return "E:CERTIFICAT_INVALIDE|certificat inconnu";
                java.security.Key cle = ks.getKey("serveur", CERT_MDP_INTERNE);
                java.security.cert.Certificate[] chaine = ks.getCertificateChain("serveur");
                char[] mdp = motdepasse.toCharArray();
                java.security.KeyStore ks2 = java.security.KeyStore.getInstance("PKCS12");
                ks2.load(null, null);
                ks2.setKeyEntry("serveur", cle, mdp, chaine);
                File fichier = new File(cheminComplet);
                File parent = fichier.getParentFile();
                if (parent != null && !parent.exists()) parent.mkdirs();
                try (FileOutputStream sortie = new FileOutputStream(fichier)) {
                    ks2.store(sortie, mdp);
                }
                return "O";
            } catch (Exception e) {
                return certErreur(e);
            }
        }

        // Charge un fichier PKCS12 (.p12 / .pfx) ; rend "O:<json>" avec id, der (base64), noms, expire (ms), ou "E:<CODE>|<detail>"
        @JavascriptInterface
        public String certCharger(String cheminComplet, String motdepasse) {
            try {
                java.security.KeyStore ks = java.security.KeyStore.getInstance("PKCS12");
                try (java.io.FileInputStream entree = new java.io.FileInputStream(new File(cheminComplet))) {
                    ks.load(entree, motdepasse.toCharArray());
                }
                String alias = null;
                java.util.Enumeration<String> al = ks.aliases();
                while (al.hasMoreElements()) {
                    String a = al.nextElement();
                    if (ks.isKeyEntry(a)) { alias = a; break; }
                }
                if (alias == null) return "E:CERTIFICAT_INVALIDE|ce fichier ne contient pas de cle privee";
                java.security.Key cle = ks.getKey(alias, motdepasse.toCharArray());
                java.security.cert.Certificate[] chaine = ks.getCertificateChain(alias);
                java.security.KeyStore ks2 = java.security.KeyStore.getInstance("PKCS12");
                ks2.load(null, null);
                ks2.setKeyEntry("serveur", cle, CERT_MDP_INTERNE, chaine);
                int id = CERT_COMPTEUR.incrementAndGet();
                CERTIFICATS.put(id, ks2);
                java.security.cert.X509Certificate x = (java.security.cert.X509Certificate) chaine[0];
                JSONObject o = new JSONObject();
                o.put("id", id);
                o.put("der", android.util.Base64.encodeToString(x.getEncoded(), android.util.Base64.NO_WRAP));
                org.json.JSONArray noms = new org.json.JSONArray();
                java.util.Collection<java.util.List<?>> san = x.getSubjectAlternativeNames();
                if (san != null) {
                    for (java.util.List<?> item : san) {
                        if (item.size() >= 2 && item.get(1) instanceof String) noms.put((String) item.get(1));
                    }
                }
                o.put("noms", noms);
                o.put("expire", x.getNotAfter().getTime());
                return "O:" + o.toString();
            } catch (Exception e) {
                return certErreur(e);
            }
        }

        // Fabrique de connexions qui ne fait confiance qu'au certificat dont l'empreinte SHA-256 est EXACTEMENT celle attendue
        // (hexadecimal minuscule). Le nom du serveur n'est pas verifie : l'empreinte l'identifie deja. Date de validite verifiee.
        private javax.net.ssl.SSLSocketFactory fabriqueEmpreinte(final String attendue) throws Exception {
            javax.net.ssl.TrustManager[] gestionnaires = new javax.net.ssl.TrustManager[] { new javax.net.ssl.X509TrustManager() {
                public void checkClientTrusted(java.security.cert.X509Certificate[] chaine, String type) throws java.security.cert.CertificateException {
                    throw new java.security.cert.CertificateException("certificat client non accepte");
                }
                public void checkServerTrusted(java.security.cert.X509Certificate[] chaine, String type) throws java.security.cert.CertificateException {
                    if (chaine == null || chaine.length == 0) throw new java.security.cert.CertificateException("aucun certificat recu");
                    String recue;
                    try {
                        recue = hexSha256(chaine[0].getEncoded());
                    } catch (Exception e) {
                        throw new java.security.cert.CertificateException("empreinte illisible");
                    }
                    if (!recue.equals(attendue))
                        throw new java.security.cert.CertificateException("empreinte recue " + recue + " differente de l'empreinte attendue");
                    chaine[0].checkValidity();
                }
                public java.security.cert.X509Certificate[] getAcceptedIssuers() {
                    return new java.security.cert.X509Certificate[0];
                }
            } };
            javax.net.ssl.SSLContext ctx = javax.net.ssl.SSLContext.getInstance("TLS");
            ctx.init(null, gestionnaires, null);
            return ctx.getSocketFactory();
        }

        // Comme connConnecter, avec chiffrement obligatoire et verification par empreinte (voir fabriqueEmpreinte)
        @JavascriptInterface
        public int connConnecterEmpreinte(final String hote, final int port, final int delaiMs, final String empreinte) {
            final int id = CONN_COMPTEUR.incrementAndGet();
            final Conn c = new Conn();
            CONNEXIONS.put(id, c);
            WEB_POOL.execute(() -> {
                try {
                    java.net.Socket s = new java.net.Socket();
                    c.socket = s;
                    s.connect(new java.net.InetSocketAddress(hote, port), delaiMs);
                    if (c.ferme) { try { s.close(); } catch (Exception ignore) { } return; }
                    s.setSoTimeout(delaiMs);
                    javax.net.ssl.SSLSocket ss = (javax.net.ssl.SSLSocket) fabriqueEmpreinte(empreinte).createSocket(s, hote, port, true);
                    ss.startHandshake();
                    c.socket = ss;
                    connDemarrerFils(c);
                } catch (Exception e) {
                    if (!c.ferme && c.erreur == null) {
                        String d = e.getMessage() == null ? "" : e.getMessage().replace((char) 10, ' ');
                        c.erreur = webCode(e, false) + "|" + d;
                    }
                }
            });
            return id;
        }

        // Comme reseauEcouter, mais chiffre avec le certificat numero certId (les clients sont acceptes apres leur negociation TLS)
        @JavascriptInterface
        public String reseauEcouterTls(int port, boolean toutes, int certId) {
            try {
                java.security.KeyStore ks = CERTIFICATS.get(certId);
                if (ks == null) return "E:CERTIFICAT_INVALIDE|certificat inconnu";
                javax.net.ssl.KeyManagerFactory kmf = javax.net.ssl.KeyManagerFactory.getInstance(javax.net.ssl.KeyManagerFactory.getDefaultAlgorithm());
                kmf.init(ks, CERT_MDP_INTERNE);
                javax.net.ssl.SSLContext ctx = javax.net.ssl.SSLContext.getInstance("TLS");
                ctx.init(kmf.getKeyManagers(), null, null);
                return ecouterAvec(port, toutes, ctx);
            } catch (Exception e) {
                return certErreur(e);
            }
        }

        // ===================== Stockage des paquets installes (prive a l'app) =====================
        // Dossier dedie, dans le stockage PRIVE de l'app (context.getFilesDir() : jamais visible
        // sans root, jamais accessible via lireFichier/ecrireFichier ni un gestionnaire de
        // fichiers classique). Volontairement SEPARE du stockage partage utilise par
        // lireFichier/ecrireFichier ci-dessus : un script .mlg ne doit jamais pouvoir lire ou
        // modifier un paquet installe directement -- seules les commandes du gestionnaire
        // (install.paquet/desinstall.paquet/liste.paquet/info.paquet, cote JS) appellent ces
        // methodes ; elles ne sont pas exposees comme fonctions MonLangage generiques.

        private File dossierPaquets() {
            File dossier = new File(context.getFilesDir(), "paquets");
            if (!dossier.exists()) dossier.mkdirs();
            return dossier;
        }

        // Rejette tout chemin relatif qui tenterait de sortir du dossier des paquets (ex: "../../"
        // ou un chemin absolu) -- le nom de paquet/module vient d'un paquet.json telecharge
        // depuis Internet, jamais totalement fiable.
        private File cheminPaquetSecurise(String cheminRelatif) throws IOException {
            File base = dossierPaquets().getCanonicalFile();
            File cible = new File(base, cheminRelatif).getCanonicalFile();
            if (!cible.getPath().equals(base.getPath()) && !cible.getPath().startsWith(base.getPath() + File.separator)) {
                throw new IOException("Chemin de paquet invalide : " + cheminRelatif);
            }
            return cible;
        }

        @JavascriptInterface
        public boolean paquetEcrireFichier(String cheminRelatif, String contenu) {
            try {
                File fichier = cheminPaquetSecurise(cheminRelatif);
                File parent = fichier.getParentFile();
                if (parent != null && !parent.exists()) parent.mkdirs();
                try (FileOutputStream sortie = new FileOutputStream(fichier)) {
                    sortie.write(contenu.getBytes(StandardCharsets.UTF_8));
                }
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public String paquetLireFichier(String cheminRelatif) {
            try {
                File fichier = cheminPaquetSecurise(cheminRelatif);
                StringBuilder contenu = new StringBuilder();
                try (BufferedReader lecteur = new BufferedReader(new InputStreamReader(
                        new FileInputStream(fichier), StandardCharsets.UTF_8))) {
                    String ligne;
                    boolean premiere = true;
                    while ((ligne = lecteur.readLine()) != null) {
                        if (!premiere) contenu.append("\\n");
                        contenu.append(ligne);
                        premiere = false;
                    }
                }
                return contenu.toString();
            } catch (Exception e) {
                return null;
            }
        }

        @JavascriptInterface
        public boolean paquetExisteFichier(String cheminRelatif) {
            try {
                File fichier = cheminPaquetSecurise(cheminRelatif);
                return fichier.exists() && fichier.isFile();
            } catch (Exception e) {
                return false;
            }
        }

        // Liste les noms (fichiers ET dossiers) directement a l'interieur du dossier relatif
        // donne (pas recursif). "" = racine du dossier des paquets (un dossier par paquet
        // installe). "[]" si le dossier n'existe pas ou en cas d'erreur.
        @JavascriptInterface
        public String paquetListerDossier(String dossierRelatif) {
            try {
                File dossier = cheminPaquetSecurise(dossierRelatif);
                if (!dossier.exists() || !dossier.isDirectory()) return "[]";
                String[] noms = dossier.list();
                if (noms == null) return "[]";
                JSONArray tableau = new JSONArray();
                for (String nom : noms) tableau.put(nom);
                return tableau.toString();
            } catch (Exception e) {
                return "[]";
            }
        }

        // Supprime un paquet installe (dossier + tout son contenu, recursif). Utilise par
        // desinstall.paquet(...). VRAI en cas de succes (ou si le dossier n'existait deja pas).
        @JavascriptInterface
        public boolean paquetSupprimerDossier(String dossierRelatif) {
            try {
                File dossier = cheminPaquetSecurise(dossierRelatif);
                if (!dossier.exists()) return true;
                return supprimerRecursif(dossier);
            } catch (Exception e) {
                return false;
            }
        }

        // ---------------- Alertes natives : alerte.son / alerte.vibre / alerte.arrete ----------------
        // Delegue a AlerteManager (etat statique : une alerte "autonome" survit au script).
        // Renvoient le numero de l'alerte (> 0), ou un code d'erreur negatif (voir AlerteManager).
        @JavascriptInterface
        public int alerteSon(String nom, int dureeSecondes, double volume, boolean autonome) {
            return AlerteManager.demarrerSon(context, nom, dureeSecondes, volume, autonome);
        }

        @JavascriptInterface
        public int alerteVibre(String motifJson, boolean autonome) {
            try {
                JSONArray tableau = new JSONArray(motifJson);
                long[] motif = new long[tableau.length()];
                for (int i = 0; i < motif.length; i++) motif[i] = tableau.getLong(i);
                return AlerteManager.demarrerVibration(context, motif, autonome);
            } catch (Exception e) {
                return 0;
            }
        }

        // id <= 0 : coupe toutes les alertes.
        @JavascriptInterface
        public void alerteArreter(int id) {
            AlerteManager.arreter(context, id);
        }

        // Fin de script : coupe les alertes en mode "script" (les autonomes continuent).
        @JavascriptInterface
        public void alerteArreterLiees() {
            AlerteManager.arreterLiees(context);
        }

        // Le telephone a-t-il un moteur de vibration ? (navigator.vibrate repond VRAI meme sans moteur.)
        @JavascriptInterface
        public boolean alerteVibreurDispo() {
            return AlerteManager.vibreurDispo(context);
        }


}
`;
fs.writeFileSync(path.join(bridgeDir, 'MonLangageBridge.java'), monLangageBridgeContent);
console.log('[patch-android] MonLangageBridge.java ecrit (implementation native partagee).');
// Zip progressif (ouvrir.zip / creer.entrer.zip / ajout.entrer.zip) : le writer est un VRAI fichier Java (scripts/MonLangageZip.java),
// teste a part sur une JVM avec des lecteurs zip independants ; seul le nom du package est remplace ici.
const zipJavaSource = fs.readFileSync(path.join(__dirname, 'MonLangageZip.java'), 'utf8');
if (zipJavaSource.indexOf('package __APPID__;') === -1) throw new Error('scripts/MonLangageZip.java : ligne "package __APPID__;" introuvable');
fs.writeFileSync(path.join(bridgeDir, 'MonLangageZip.java'), zipJavaSource.replace('package __APPID__;', 'package ' + appId + ';'));
console.log('[patch-android] MonLangageZip.java ecrit (ecriture zip progressive).');
const zipLectureSource = fs.readFileSync(path.join(__dirname, 'MonLangageZipLecture.java'), 'utf8');
if (zipLectureSource.indexOf('package __APPID__;') === -1) throw new Error('scripts/MonLangageZipLecture.java : ligne "package __APPID__;" introuvable');
fs.writeFileSync(path.join(bridgeDir, 'MonLangageZipLecture.java'), zipLectureSource.replace('package __APPID__;', 'package ' + appId + ';'));
console.log('[patch-android] MonLangageZipLecture.java ecrit (lecture zip par morceaux).');

/* ---------- 2) MainActivity.java ---------- */
const mainActivityDir = path.join('android', 'app', 'src', 'main', 'java', ...appId.split('.'));
const mainActivityPath = path.join(mainActivityDir, 'MainActivity.java');

const mainActivityContent = `package ${appId};

import android.app.Activity;
import android.app.PendingIntent;
import android.content.Context;
import android.content.BroadcastReceiver;
import android.content.Intent;
import android.content.IntentFilter;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.Settings;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import androidx.core.content.FileProvider;
import com.getcapacitor.BridgeActivity;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

// Activite Android native de MonLangage.
// Fournit un pont JavaScript (window.MonLangage) qui donne un acces direct au
// stockage de l'appareil (pas de selecteur systeme Android) : l'editeur affiche
// son propre navigateur de dossiers, dans le style de l'app.
public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getBridge().getWebView().addJavascriptInterface(new MainActivityBridge(), "MonLangage");
        // Le service est une infrastructure de l'application : il demarre automatiquement
        // a l'ouverture de MonLangage. Aucune commande MLG n'est necessaire pour l'activer.
        Intent serviceIntent = new Intent(MainActivity.this, MonLangageService.class);
        serviceIntent.setAction(MonLangageService.ACTION_START);
        androidx.core.content.ContextCompat.startForegroundService(MainActivity.this, serviceIntent);
        MonLangageBridge.definirActivitePrincipale(MainActivity.this);
        // savedInstanceState != null : l'activite est RECREEE (rotation, memoire faible...) et son intent
        // d'origine (le .mlg a ouvrir) est toujours la : sans cette garde, le meme fichier etait reouvert
        // a chaque recreation, donc duplique dans un nouvel onglet.
        if (savedInstanceState == null) traiterIntentOuverture(getIntent());
    }

    @Override
    public void onResume() {
        super.onResume();
        MonLangageBridge.definirActivitePrincipale(MainActivity.this);
    }

    @Override
    public void onStop() {
        MonLangageBridge.effacerActivitePrincipale(MainActivity.this);
        super.onStop();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        traiterIntentOuverture(intent);
    }

    private class MainActivityBridge extends MonLangageBridge {
        MainActivityBridge() { super(MainActivity.this, MainActivity.this); }

        // service.demarrer() cote MonLangage : demarre MonLangageService (notification
        // persistante "MonLangage actif" + bouton Arreter, comme Termux). Sans effet si
        // deja demarre.
        @JavascriptInterface
        public void demarrerServiceArrierePlan() {
            Intent intent = new Intent(MainActivity.this, MonLangageService.class);
            intent.setAction(MonLangageService.ACTION_START);
            androidx.core.content.ContextCompat.startForegroundService(MainActivity.this, intent);
        }

        // service.executer(script) cote MonLangage : envoie un script a executer par
        // MonLangageService. Demarre le service automatiquement s'il n'est pas deja actif.
        // Chaque appel est une execution independante (pas d'etat partage entre deux
        // scripts envoyes au service -- voir commentaire dans MonLangageService.java).
        @JavascriptInterface
        public void envoyerScriptService(String script) {
            Intent intent = new Intent(MainActivity.this, MonLangageService.class);
            intent.setAction(MonLangageService.ACTION_RUN);
            intent.putExtra(MonLangageService.EXTRA_SCRIPT, script);
            androidx.core.content.ContextCompat.startForegroundService(MainActivity.this, intent);
        }

        @JavascriptInterface
        public boolean serviceScriptEnCours() {
            return getSharedPreferences("monlangage_service_prefs", MODE_PRIVATE)
                .getBoolean("script_actif", false);
        }

        @JavascriptInterface
        public int dernierResultatServiceId() {
            return getSharedPreferences("monlangage_service_prefs", MODE_PRIVATE)
                .getInt("dernier_id", 0);
        }

        @JavascriptInterface
        public String dernierResultatService() {
            return getSharedPreferences("monlangage_service_prefs", MODE_PRIVATE)
                .getString("dernier_resultat", "");
        }

        // Arret d'urgence du SCRIPT uniquement. Le service foreground reste actif.
        @JavascriptInterface
        public void arreterScriptService() {
            Intent intent = new Intent(MainActivity.this, MonLangageService.class);
            intent.setAction(MonLangageService.ACTION_CANCEL_SCRIPT);
            startService(intent);
        }

        // service.arreter() cote MonLangage : arrete MonLangageService (equivalent du
        // bouton "Arreter" de la notification).
        @JavascriptInterface
        public void arreterServiceArrierePlan() {
            Intent intent = new Intent(MainActivity.this, MonLangageService.class);
            intent.setAction(MonLangageService.ACTION_STOP);
            startService(intent);
        }
        }

    private void envoyerTexteAuWebView(String texte, String nom, String dossier, String origine) {
        String texteEchappe = JSONObject.quote(texte);
        String nomEchappe = JSONObject.quote(nom);
        String dossierEchappe = dossier == null ? "null" : JSONObject.quote(dossier);
        String origineEchappee = origine == null ? "null" : JSONObject.quote(origine);
        String js = "window.chargerFichierExterne && window.chargerFichierExterne(" + texteEchappe + ", " + nomEchappe
                + ", " + dossierEchappe + ", " + origineEchappee + ");";

        // Le fichier peut etre choisi juste apres le demarrage de l'application.
        // post() attend que la WebView soit prete avant d'appeler JavaScript.
        getBridge().getWebView().post(() ->
            getBridge().getWebView().evaluateJavascript(js, null)
        );
    }

    // Chemin reel d'un fichier recu par "Ouvrir avec..." quand le fournisseur permet de le retrouver
    // (docId du stockage : "primary:Documents/x.txt" -> /storage/emulated/0/Documents/x.txt ; "raw:/chemin" des
    // telechargements). null sinon. Methode pure (sans Android) pour pouvoir etre testee.
    static String cheminDepuisDocument(String autorite, String docId, String racinePrimaire) {
        if (autorite == null || docId == null) return null;
        if ("com.android.externalstorage.documents".equals(autorite)) {
            int deuxPoints = docId.indexOf(':');
            if (deuxPoints <= 0) return null;
            String volume = docId.substring(0, deuxPoints);
            String reste = docId.substring(deuxPoints + 1);
            String base = "primary".equalsIgnoreCase(volume) ? racinePrimaire : "/storage/" + volume;
            return reste.isEmpty() ? base : base + "/" + reste;
        }
        if ("com.android.providers.downloads.documents".equals(autorite) && docId.startsWith("raw:")) {
            String brut = docId.substring(4);
            return brut.startsWith("/") ? brut : null;
        }
        return null;
    }

    // Nom lisible de la source d'un fichier quand son vrai dossier est inconnu.
    static String nomFournisseur(String autorite) {
        if (autorite == null || autorite.isEmpty()) return "autre application";
        if (autorite.startsWith("com.android.providers.downloads")) return "Telechargements";
        if (autorite.startsWith("com.google.android.apps.docs")) return "Google Drive";
        if (autorite.startsWith("com.whatsapp")) return "WhatsApp";
        if (autorite.startsWith("com.android.externalstorage")) return "Stockage";
        if (autorite.startsWith("com.android.providers.media") || "media".equals(autorite)) return "Medias";
        return autorite;
    }

    private String obtenirCheminReel(Uri uri) {
        try {
            String chemin = null;
            if ("file".equals(uri.getScheme())) {
                chemin = uri.getPath();
            } else if (android.provider.DocumentsContract.isDocumentUri(this, uri)) {
                chemin = cheminDepuisDocument(uri.getAuthority(),
                        android.provider.DocumentsContract.getDocumentId(uri),
                        Environment.getExternalStorageDirectory().getAbsolutePath());
            }
            if (chemin == null) {
                // Certains fournisseurs (medias, anciens telechargements) donnent le chemin dans la colonne _data.
                try (android.database.Cursor curseur = getContentResolver().query(
                        uri, new String[] { "_data" }, null, null, null)) {
                    if (curseur != null && curseur.moveToFirst()) {
                        int index = curseur.getColumnIndex("_data");
                        if (index >= 0) chemin = curseur.getString(index);
                    }
                } catch (Exception ignoree) { }
            }
            if (chemin != null && new File(chemin).isFile()) return chemin;
        } catch (Exception ignoree) { }
        return null;
    }

    private String obtenirNomFichier(Uri uri) {
        String nom = null;
        try (android.database.Cursor cursor = getContentResolver().query(
                uri, new String[] { android.provider.OpenableColumns.DISPLAY_NAME },
                null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int index = cursor.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME);
                if (index >= 0) nom = cursor.getString(index);
            }
        } catch (Exception ignored) { }
        if (nom == null || nom.trim().isEmpty()) {
            String dernier = uri.getLastPathSegment();
            nom = (dernier == null || dernier.trim().isEmpty()) ? "Sans fichier" : dernier;
        }
        return nom;
    }

    // Fichier .mlg ouvert depuis une autre appli (association .mlg / "Ouvrir avec...").
    private void traiterIntentOuverture(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return;

        Uri uri = intent.getData();
        if (uri == null) return;

        // Un meme intent ne doit etre traite qu'une fois (il peut etre redonne par le systeme).
        if (intent.getBooleanExtra("monlangage_ouverture_traitee", false)) return;
        intent.putExtra("monlangage_ouverture_traitee", true);

        try {
            // Lecture exacte (comme lireFichierEditeur) : le dernier retour a la ligne n'est plus perdu.
            java.io.ByteArrayOutputStream octetsLus = new java.io.ByteArrayOutputStream();
            try (java.io.InputStream entree = getContentResolver().openInputStream(uri)) {
                byte[] tampon = new byte[8192];
                int lus;
                while (entree != null && (lus = entree.read(tampon)) != -1) octetsLus.write(tampon, 0, lus);
            }

            String texte = new String(octetsLus.toByteArray(), StandardCharsets.UTF_8);

            // L'intent peut arriver avant la fin du chargement de index.html.
            // On attend un peu avant d'appeler chargerFichierExterne().
            final String nomOuvert = obtenirNomFichier(uri);
            final String cheminReel = obtenirCheminReel(uri);
            final String dossierOuvert = cheminReel == null ? null : new File(cheminReel).getParent();
            final String origineOuverte = cheminReel != null ? null : nomFournisseur(uri.getAuthority());
            getBridge().getWebView().postDelayed(
                () -> envoyerTexteAuWebView(texte, nomOuvert, dossierOuvert, origineOuverte),
                1200
            );

        } catch (Exception e) {
            e.printStackTrace();
        }
    }
}
`;

fs.mkdirSync(mainActivityDir, { recursive: true });
fs.writeFileSync(mainActivityPath, mainActivityContent);
console.log('[patch-android] MainActivity.java remplace.');

/* ---------- 3) AlarmScheduler.java / AlarmReceiver.java / BootReceiver.java ---------- */
// Ces 3 fichiers vont dans le meme dossier que MainActivity.java (meme package ${appId}).

const alarmSchedulerContent = `package ${appId};

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.Calendar;
import java.util.HashSet;
import java.util.Set;

// Logique PARTAGEE de calcul/programmation des alarmes planifier(...), utilisee par
// MainActivity (MonLangageBridge, premiere programmation), AlarmReceiver (re-programmation
// pour la semaine suivante apres chaque declenchement) et BootReceiver (re-armement apres un
// redemarrage du telephone -- Android efface TOUTES les alarmes AlarmManager au reboot, donc
// rien ne se declencherait plus si on ne les reprogrammait pas nous-memes a chaque demarrage).
public class AlarmScheduler {
    public static final String PREFS_NAME = "monlangage_alarmes";

    // Meme calcul que secondesJusquaProchain(...) cote MonLangage (JS, index.html), en
    // millisecondes : delai avant la PROCHAINE occurrence du jour de semaine (1=lundi..
    // 7=dimanche, meme convention francaise/ISO des deux cotes) et de l'heure:minute donnes.
    // Si le moment cible est deja passe (ou en cours) aujourd'hui, bascule a la semaine
    // suivante -- jamais 0, jamais negatif.
    public static long calculerDelaiMs(int jourSemaine, int heure, int minute) {
        Calendar maintenant = Calendar.getInstance();
        Calendar cible = (Calendar) maintenant.clone();
        cible.set(Calendar.HOUR_OF_DAY, heure);
        cible.set(Calendar.MINUTE, minute);
        cible.set(Calendar.SECOND, 0);
        cible.set(Calendar.MILLISECOND, 0);

        // Calendar.DAY_OF_WEEK : SUNDAY=1..SATURDAY=7. Notre convention MonLangage est
        // 1=lundi..7=dimanche : on convertit avant de calculer l'ecart de jours.
        int jourActuelCal = maintenant.get(Calendar.DAY_OF_WEEK);
        int jourCibleCal = (jourSemaine % 7) + 1;

        int ecart = jourCibleCal - jourActuelCal;
        cible.add(Calendar.DAY_OF_MONTH, ecart);
        if (cible.getTimeInMillis() <= maintenant.getTimeInMillis()) {
            cible.add(Calendar.DAY_OF_MONTH, 7);
        }
        return cible.getTimeInMillis() - maintenant.getTimeInMillis();
    }

    // Identifiant stable pour un creneau (jourSemaine, heure, minute) : sert de requestCode
    // de PendingIntent ET de cle de sauvegarde -- planifier() une 2e fois sur le meme creneau
    // remplace le message existant plutot que d'empiler une 2e alarme independante.
    public static int idPour(int jourSemaine, int heure, int minute) {
        return jourSemaine * 10000 + heure * 100 + minute;
    }

    // Programme (ou re-programme) l'alarme pour la PROCHAINE occurrence, et sauvegarde le
    // creneau pour survivre a un redemarrage (BootReceiver).
    public static void programmer(Context context, int jourSemaine, int heure, int minute, String message) {
        long delaiMs = calculerDelaiMs(jourSemaine, heure, minute);
        int id = idPour(jourSemaine, heure, minute);
        programmerAvecDelai(context, id, jourSemaine, heure, minute, message, delaiMs);
        sauvegarder(context, jourSemaine, heure, minute, message);
    }

    static void programmerAvecDelai(Context context, int id, int jourSemaine, int heure, int minute, String message, long delaiMs) {
        Intent intent = new Intent(context, AlarmReceiver.class);
        intent.putExtra("id", id);
        intent.putExtra("jourSemaine", jourSemaine);
        intent.putExtra("heure", heure);
        intent.putExtra("minute", minute);
        intent.putExtra("message", message);
        PendingIntent pi = PendingIntent.getBroadcast(context, id, intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        AlarmManager gestionnaire = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        long declenchementMs = System.currentTimeMillis() + delaiMs;
        gestionnaire.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, declenchementMs, pi);
    }

    // Annule l'alarme d'un creneau et sa sauvegarde (plus reprogrammee apres reboot non plus).
    // Renvoie VRAI si un creneau etait effectivement programme (et a donc ete annule), FAUX
    // si on appelle annuler(...) sur un creneau qui n'existait pas -- AlarmManager.cancel(...)
    // ne signale jamais lui-meme si l'alarme existait vraiment, d'ou cette verification
    // prealable dans notre propre sauvegarde (meme source de verite que listerJson/
    // reprogrammerTout).
    public static boolean annuler(Context context, int jourSemaine, int heure, int minute) {
        String cle = jourSemaine + "_" + heure + "_" + minute;
        SharedPreferences prefsCheck = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        boolean existait = prefsCheck.getStringSet("cles", new HashSet<>()).contains(cle);

        int id = idPour(jourSemaine, heure, minute);
        Intent intent = new Intent(context, AlarmReceiver.class);
        PendingIntent pi = PendingIntent.getBroadcast(context, id, intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        AlarmManager gestionnaire = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        gestionnaire.cancel(pi);
        pi.cancel();
        supprimerSauvegarde(context, jourSemaine, heure, minute);
        return existait;
    }

    // Liste toutes les alarmes actuellement programmees et sauvegardees, en JSON :
    // [{"jourSemaine":1,"heure":7,"minute":30,"message":"..."}, ...]. "[]" si aucune.
    public static String listerJson(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        Set<String> cles = prefs.getStringSet("cles", new HashSet<>());
        JSONArray tableau = new JSONArray();
        for (String cle : cles) {
            String[] parties = cle.split("_");
            if (parties.length != 3) continue;
            try {
                int jourSemaine = Integer.parseInt(parties[0]);
                int heure = Integer.parseInt(parties[1]);
                int minute = Integer.parseInt(parties[2]);
                String message = prefs.getString("msg_" + cle, "");
                JSONObject o = new JSONObject();
                o.put("jourSemaine", jourSemaine);
                o.put("heure", heure);
                o.put("minute", minute);
                o.put("message", message);
                tableau.put(o);
            } catch (Exception ignoree) { }
        }
        return tableau.toString();
    }

    private static void sauvegarder(Context context, int jourSemaine, int heure, int minute, String message) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String cle = jourSemaine + "_" + heure + "_" + minute;
        Set<String> cles = new HashSet<>(prefs.getStringSet("cles", new HashSet<>()));
        cles.add(cle);
        prefs.edit().putStringSet("cles", cles).putString("msg_" + cle, message).apply();
    }

    private static void supprimerSauvegarde(Context context, int jourSemaine, int heure, int minute) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String cle = jourSemaine + "_" + heure + "_" + minute;
        Set<String> cles = new HashSet<>(prefs.getStringSet("cles", new HashSet<>()));
        cles.remove(cle);
        prefs.edit().putStringSet("cles", cles).remove("msg_" + cle).apply();
    }

    // Re-arme TOUTES les alarmes sauvegardees (appele par BootReceiver juste apres un
    // redemarrage du telephone).
    public static void reprogrammerTout(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        Set<String> cles = prefs.getStringSet("cles", new HashSet<>());
        for (String cle : cles) {
            String[] parties = cle.split("_");
            if (parties.length != 3) continue;
            try {
                int jourSemaine = Integer.parseInt(parties[0]);
                int heure = Integer.parseInt(parties[1]);
                int minute = Integer.parseInt(parties[2]);
                String message = prefs.getString("msg_" + cle, "");
                long delaiMs = calculerDelaiMs(jourSemaine, heure, minute);
                int id = idPour(jourSemaine, heure, minute);
                programmerAvecDelai(context, id, jourSemaine, heure, minute, message, delaiMs);
            } catch (NumberFormatException ignoree) { }
        }
    }
}
`;

const alarmReceiverContent = `package ${appId};

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

// Recoit le declenchement d'une alarme programmee par planifier(...) : affiche la
// notification, puis SE RE-PROGRAMME lui-meme pour l'occurrence suivante (les alarmes
// AlarmManager sont "one-shot" -- pas de recurrence "chaque lundi" native -- donc c'est ce
// re-declenchement manuel qui rend planifier() hebdomadaire).
public class AlarmReceiver extends BroadcastReceiver {
    public static final String CHANNEL_ID = "monlangage_planifier";

    @Override
    public void onReceive(Context context, Intent intent) {
        int jourSemaine = intent.getIntExtra("jourSemaine", 1);
        int heure = intent.getIntExtra("heure", 9);
        int minute = intent.getIntExtra("minute", 0);
        String message = intent.getStringExtra("message");
        if (message == null) message = "";
        int id = intent.getIntExtra("id", 0);

        afficherNotification(context, id, message);

        // Re-programme immediatement pour la PROCHAINE occurrence (dans 7 jours normalement,
        // puisqu'on vient tout juste de declencher celle d'aujourd'hui).
        AlarmScheduler.programmer(context, jourSemaine, heure, minute, message);
    }

    private void afficherNotification(Context context, int id, String message) {
        NotificationManager gestionnaire =
            (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel canal = new NotificationChannel(
                CHANNEL_ID, "Rappels MonLangage", NotificationManager.IMPORTANCE_DEFAULT);
            gestionnaire.createNotificationChannel(canal);
        }

        Intent ouvrirApp = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        PendingIntent contenuIntent = null;
        if (ouvrirApp != null) {
            contenuIntent = PendingIntent.getActivity(context, id, ouvrirApp,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        }

        Notification.Builder constructeur = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
            ? new Notification.Builder(context, CHANNEL_ID)
            : new Notification.Builder(context);
        constructeur.setContentTitle("MonLangage")
                    .setContentText(message)
                    .setSmallIcon(android.R.drawable.ic_dialog_info)
                    .setAutoCancel(true);
        if (contenuIntent != null) constructeur.setContentIntent(contenuIntent);

        gestionnaire.notify(id, constructeur.build());
    }
}
`;

const bootReceiverContent = `package ${appId};

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;

// Android efface TOUTES les alarmes AlarmManager a chaque redemarrage du telephone : sans ce
// receiver, une alarme planifiee avec planifier() disparaitrait silencieusement au premier
// reboot. Reprogramme toutes les alarmes sauvegardees (AlarmScheduler.reprogrammerTout).
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) {
            AlarmScheduler.reprogrammerTout(context);
        }
    }
}
`;

fs.writeFileSync(path.join(mainActivityDir, 'AlarmScheduler.java'), alarmSchedulerContent);
fs.writeFileSync(path.join(mainActivityDir, 'AlarmReceiver.java'), alarmReceiverContent);
fs.writeFileSync(path.join(mainActivityDir, 'BootReceiver.java'), bootReceiverContent);
console.log('[patch-android] AlarmScheduler.java / AlarmReceiver.java / BootReceiver.java ecrits.');

/* ---------- AlerteManager.java / AlerteStopReceiver.java / AlerteService.java : alertes natives ---------- */
const alerteManagerContent = `package ${appId};

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.media.MediaPlayer;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.VibrationEffect;
import android.os.Vibrator;
import java.util.ArrayList;
import java.util.List;

// Alertes natives alerte.son(...) / alerte.vibre(...) de MonLangage.
// Elles passent par le canal AUDIO "alarme" d'Android et par des vibrations declarees "alarme" :
// comme l'application Horloge, elles sonnent et vibrent meme si le telephone est en silencieux
// ou en vibreur. Seuls un volume d'alarme a zero ou le mode "Ne pas deranger" (si l'exception
// des alarmes y est desactivee) peuvent les etouffer : l'application ne peut pas les contourner.
//
// Etat statique unique, independant de la WebView : une alerte "autonome" continue donc apres la
// fin du script, avec une notification portant un bouton "Arreter". Une alerte "script" est
// coupee a la fin du script (arreterLiees). Duree maximale de securite : 300 secondes par appel.
public class AlerteManager {
    public static final int NOTIF_ID = 74201;
    private static final String CANAL_ID = "monlangage_alerte";
    private static final int DUREE_MAX_SEC = 300;
    private static final int ALERTES_SONS_MAX = 8;
    private static final int TAUX = 22050;

    private static final Handler HANDLER = new Handler(Looper.getMainLooper());
    private static final List<Alerte> ALERTES = new ArrayList<Alerte>();
    private static int prochainId = 1;
    private static PowerManager.WakeLock verrou = null;
    private static boolean volumeModifie = false;
    private static int volumeAvant = 0;
    private static boolean serviceDemarre = false;

    private static class Alerte {
        int id;
        boolean autonome;
        boolean vibration;
        MediaPlayer lecteur;
        AudioTrack piste;
        Vibrator vibreur;
        Runnable fin;
    }

    private static AudioAttributes attributsAlarme() {
        return new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();
    }

    // ---------------------------------------------------------------- son

    // nom : "defaut" (sonnerie d'alarme du telephone), "sirene" ou "bip" (sons generes).
    // volume : de 0 a 1, ou -1 pour garder le volume d'alarme regle par l'utilisateur.
    // Renvoie le numero de l'alerte (> 0), ou un code d'erreur negatif :
    // -1 aucune sonnerie d'alarme par defaut, -2 Android a refuse de la lire, -3 son genere non initialise.
    public static synchronized int demarrerSon(Context ctx, String nom, int dureeSec, double volume, boolean autonome) {
        try {
            final Context c = ctx.getApplicationContext();
            if (dureeSec < 1) dureeSec = 1;
            if (dureeSec > DUREE_MAX_SEC) dureeSec = DUREE_MAX_SEC;
            while (compterSons() >= ALERTES_SONS_MAX) {
                Alerte vieille = plusAncienSon();
                if (vieille == null) break;
                liberer(vieille);
                ALERTES.remove(vieille);
            }
            if (volume >= 0.0) appliquerVolume(c, volume);
            Alerte a = new Alerte();
            a.id = prochainId++;
            a.autonome = autonome;
            int etat = "defaut".equals(nom) ? lireSonnerie(c, a) : lireTonalite(a, nom);
            if (etat != 0) {
                apresChangement(c);
                return etat;
            }
            enregistrer(c, a, dureeSec * 1000L);
            return a.id;
        } catch (Exception e) {
            return -2;
        }
    }

    // 0 = ok, sinon code d'erreur negatif (voir demarrerSon).
    private static int lireSonnerie(Context c, Alerte a) {
        Uri uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
        if (uri == null) uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
        if (uri == null) uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        if (uri == null) return -1;
        MediaPlayer mp = new MediaPlayer();
        try {
            mp.setAudioAttributes(attributsAlarme());
            mp.setDataSource(c, uri);
            mp.setLooping(true);
            mp.prepare();
            mp.start();
        } catch (Exception e) {
            try { mp.release(); } catch (Exception ignore) { }
            return -2;
        }
        a.lecteur = mp;
        return 0;
    }

    private static int lireTonalite(Alerte a, String nom) {
        short[] pcm = genererPcm(nom);
        if (pcm == null) return -2;
        AudioTrack t = null;
        try {
            // Constructeur "STREAM_ALARM" : fonctionne sur toutes les versions d'Android.
            t = new AudioTrack(AudioManager.STREAM_ALARM, TAUX, AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT, pcm.length * 2, AudioTrack.MODE_STATIC);
            // En mode STATIC, l'etat juste apres la construction est STATE_NO_STATIC_DATA (et non
            // STATE_INITIALIZED) : il ne devient INITIALIZED qu'APRES l'ecriture des donnees.
            // Seul STATE_UNINITIALIZED signale un vrai echec de creation.
            if (t.getState() == AudioTrack.STATE_UNINITIALIZED) {
                t.release();
                return -3;
            }
            int ecrits = t.write(pcm, 0, pcm.length);
            if (ecrits != pcm.length || t.getState() != AudioTrack.STATE_INITIALIZED) {
                t.release();
                return -3;
            }
            // Boucle : si Android refuse les points de boucle, le son jouera une seule fois (non fatal).
            t.setLoopPoints(0, pcm.length, -1);
            t.play();
        } catch (Exception e) {
            try { if (t != null) t.release(); } catch (Exception ignore) { }
            return -2;
        }
        a.piste = t;
        return 0;
    }

    // Sons generes sans aucun fichier : un buffer court rejoue en boucle.
    private static short[] genererPcm(String nom) {
        if ("sirene".equals(nom)) {
            int n = TAUX * 2;
            short[] s = new short[n];
            double phase = 0.0;
            for (int i = 0; i < n; i++) {
                double t = (double) i / n;
                double tri = t < 0.5 ? t * 2.0 : 2.0 - t * 2.0;
                double f = 600.0 + 600.0 * tri;
                phase += 2.0 * Math.PI * f / TAUX;
                s[i] = (short) (Math.sin(phase) * 26000.0);
            }
            return s;
        }
        if ("bip".equals(nom)) {
            int n = TAUX;
            short[] s = new short[n];
            int lon = (int) (TAUX * 0.12);
            int[] debuts = new int[] { 0, (int) (TAUX * 0.24) };
            for (int d = 0; d < debuts.length; d++) {
                for (int i = 0; i < lon; i++) {
                    double env = Math.min(1.0, Math.min(i, lon - 1 - i) / (TAUX * 0.005));
                    s[debuts[d] + i] = (short) (Math.sin(2.0 * Math.PI * 1000.0 * i / TAUX) * 26000.0 * env);
                }
            }
            return s;
        }
        return null;
    }

    // ---------------------------------------------------------- vibration

    // Le telephone a-t-il un moteur de vibration ?
    public static boolean vibreurDispo(Context ctx) {
        try {
            Vibrator vib = (Vibrator) ctx.getApplicationContext().getSystemService(Context.VIBRATOR_SERVICE);
            return vib != null && vib.hasVibrator();
        } catch (Exception e) {
            return false;
        }
    }

    // motif : durees en ms qui alternent pause, vibration, pause... (comme Android).
    // Renvoie le numero de l'alerte (> 0), ou un code d'erreur negatif :
    // -1 pas de moteur de vibration, -2 Android a refuse (permission VIBRATE absente...), -3 motif invalide.
    public static synchronized int demarrerVibration(Context ctx, long[] motif, boolean autonome) {
        try {
            final Context c = ctx.getApplicationContext();
            Vibrator vib = (Vibrator) c.getSystemService(Context.VIBRATOR_SERVICE);
            if (vib == null || !vib.hasVibrator()) return -1;
            long total = 0;
            for (int i = 0; i < motif.length; i++) total += motif[i];
            if (total < 1 || total > DUREE_MAX_SEC * 1000L) return -3;
            // Un seul moteur de vibration : la nouvelle remplace l'ancienne.
            List<Alerte> anciennes = new ArrayList<Alerte>();
            for (int i = 0; i < ALERTES.size(); i++) if (ALERTES.get(i).vibration) anciennes.add(ALERTES.get(i));
            for (int i = 0; i < anciennes.size(); i++) {
                liberer(anciennes.get(i));
                ALERTES.remove(anciennes.get(i));
            }
            AudioAttributes attrs = attributsAlarme();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vib.vibrate(VibrationEffect.createWaveform(motif, -1), attrs);
            } else {
                vib.vibrate(motif, -1, attrs);
            }
            Alerte a = new Alerte();
            a.id = prochainId++;
            a.autonome = autonome;
            a.vibration = true;
            a.vibreur = vib;
            enregistrer(c, a, total + 300L);
            return a.id;
        } catch (Exception e) {
            return -2;
        }
    }

    // --------------------------------------------------------------- arret

    // id <= 0 : coupe toutes les alertes ; sinon seulement celle-la (un numero inconnu est ignore).
    public static synchronized void arreter(Context ctx, int id) {
        Context c = ctx.getApplicationContext();
        List<Alerte> aCouper = new ArrayList<Alerte>();
        for (int i = 0; i < ALERTES.size(); i++) {
            Alerte a = ALERTES.get(i);
            if (id <= 0 || a.id == id) aCouper.add(a);
        }
        for (int i = 0; i < aCouper.size(); i++) {
            liberer(aCouper.get(i));
            ALERTES.remove(aCouper.get(i));
        }
        apresChangement(c);
    }

    // Fin de script : coupe les alertes en mode "script" ; les autonomes continuent.
    public static synchronized void arreterLiees(Context ctx) {
        Context c = ctx.getApplicationContext();
        List<Alerte> aCouper = new ArrayList<Alerte>();
        for (int i = 0; i < ALERTES.size(); i++) if (!ALERTES.get(i).autonome) aCouper.add(ALERTES.get(i));
        for (int i = 0; i < aCouper.size(); i++) {
            liberer(aCouper.get(i));
            ALERTES.remove(aCouper.get(i));
        }
        apresChangement(c);
    }

    // ------------------------------------------------------------- interne

    private static int compterSons() {
        int n = 0;
        for (int i = 0; i < ALERTES.size(); i++) if (!ALERTES.get(i).vibration) n++;
        return n;
    }

    private static Alerte plusAncienSon() {
        for (int i = 0; i < ALERTES.size(); i++) if (!ALERTES.get(i).vibration) return ALERTES.get(i);
        return null;
    }

    private static void enregistrer(final Context c, Alerte a, long dureeMs) {
        final int id = a.id;
        a.fin = new Runnable() {
            public void run() { arreter(c, id); }
        };
        ALERTES.add(a);
        HANDLER.postDelayed(a.fin, dureeMs);
        preparerEnvironnement(c);
    }

    private static void liberer(Alerte a) {
        if (a.fin != null) HANDLER.removeCallbacks(a.fin);
        if (a.lecteur != null) {
            try { a.lecteur.stop(); } catch (Exception ignore) { }
            try { a.lecteur.release(); } catch (Exception ignore) { }
            a.lecteur = null;
        }
        if (a.piste != null) {
            try { a.piste.stop(); } catch (Exception ignore) { }
            try { a.piste.release(); } catch (Exception ignore) { }
            a.piste = null;
        }
        if (a.vibration && a.vibreur != null) {
            try { a.vibreur.cancel(); } catch (Exception ignore) { }
            a.vibreur = null;
        }
    }

    private static boolean ilYAutonome() {
        for (int i = 0; i < ALERTES.size(); i++) if (ALERTES.get(i).autonome) return true;
        return false;
    }

    // Verrou CPU (l'ecran peut etre eteint), notification "Arreter" et service premier-plan
    // pour les alertes autonomes.
    private static void preparerEnvironnement(Context c) {
        try {
            if (verrou == null || !verrou.isHeld()) {
                PowerManager pm = (PowerManager) c.getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    verrou = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "monlangage:alerte");
                    verrou.acquire(DUREE_MAX_SEC * 1000L + 10000L);
                }
            }
        } catch (Exception ignore) { }
        if (ilYAutonome()) publierNotification(c);
    }

    // Appele apres chaque arret : remet le volume, relache le verrou, retire la notification.
    private static void apresChangement(Context c) {
        if (ALERTES.isEmpty()) {
            restaurerVolume(c);
            try {
                if (verrou != null && verrou.isHeld()) verrou.release();
            } catch (Exception ignore) { }
            verrou = null;
        }
        if (!ilYAutonome()) retirerNotification(c);
    }

    private static void appliquerVolume(Context c, double v) {
        try {
            AudioManager am = (AudioManager) c.getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            if (!volumeModifie) {
                volumeAvant = am.getStreamVolume(AudioManager.STREAM_ALARM);
                volumeModifie = true;
            }
            int max = am.getStreamMaxVolume(AudioManager.STREAM_ALARM);
            int niveau = (int) Math.round(v * max);
            if (niveau < 1 && v > 0.0) niveau = 1;
            am.setStreamVolume(AudioManager.STREAM_ALARM, niveau, 0);
        } catch (Exception ignore) { }
    }

    private static void restaurerVolume(Context c) {
        if (!volumeModifie) return;
        volumeModifie = false;
        try {
            AudioManager am = (AudioManager) c.getSystemService(Context.AUDIO_SERVICE);
            if (am != null) am.setStreamVolume(AudioManager.STREAM_ALARM, volumeAvant, 0);
        } catch (Exception ignore) { }
    }

    private static void creerCanal(Context c) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                NotificationChannel canal = new NotificationChannel(CANAL_ID, "Alertes MonLangage", NotificationManager.IMPORTANCE_HIGH);
                canal.setSound(null, null);
                canal.enableVibration(false);
                nm.createNotificationChannel(canal);
            }
        }
    }

    // Notification persistante avec le bouton "Arreter" (aussi utilisee comme notification du service).
    public static Notification notificationService(Context c) {
        creerCanal(c);
        Intent arret = new Intent(c, AlerteStopReceiver.class);
        PendingIntent piArret = PendingIntent.getBroadcast(c, 1, arret,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
            ? new Notification.Builder(c, CANAL_ID)
            : new Notification.Builder(c);
        b.setContentTitle("Alerte MonLangage")
         .setContentText("Une alerte est en cours")
         .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
         .setOngoing(true)
         .setCategory(Notification.CATEGORY_ALARM)
         .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Arr\\u00eater", piArret);
        Intent ouvrir = c.getPackageManager().getLaunchIntentForPackage(c.getPackageName());
        if (ouvrir != null) {
            b.setContentIntent(PendingIntent.getActivity(c, 2, ouvrir,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
        }
        return b.build();
    }

    private static void publierNotification(Context c) {
        try {
            NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.notify(NOTIF_ID, notificationService(c));
        } catch (Exception ignore) { }
        if (!serviceDemarre) {
            // Service premier-plan : garde le processus en vie pendant l'alerte. Si Android refuse de le
            // demarrer (app en arriere-plan), l'alerte joue quand meme, avec sa notification.
            try {
                Intent i = new Intent(c, AlerteService.class);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) c.startForegroundService(i);
                else c.startService(i);
                serviceDemarre = true;
            } catch (Exception ignore) { }
        }
    }

    private static void retirerNotification(Context c) {
        try {
            if (serviceDemarre) {
                c.stopService(new Intent(c, AlerteService.class));
                serviceDemarre = false;
            }
        } catch (Exception ignore) { }
        try {
            NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) nm.cancel(NOTIF_ID);
        } catch (Exception ignore) { }
    }
}
`;

const alerteStopReceiverContent = `package ${appId};

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

// Bouton "Arreter" de la notification d'une alerte autonome : coupe toutes les alertes.
public class AlerteStopReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        AlerteManager.arreter(context, 0);
    }
}
`;

const alerteServiceContent = `package ${appId};

import android.app.Notification;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

// Service premier-plan (type lecture multimedia) qui garde le processus en vie pendant une alerte
// autonome ; sa notification est celle de l'alerte, avec le bouton "Arreter".
public class AlerteService extends Service {
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            Notification n = AlerteManager.notificationService(this);
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(AlerteManager.NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(AlerteManager.NOTIF_ID, n);
            }
        } catch (Exception e) {
            stopSelf();
        }
        return START_NOT_STICKY;
    }
}
`;

fs.writeFileSync(path.join(mainActivityDir, 'AlerteManager.java'), alerteManagerContent);
fs.writeFileSync(path.join(mainActivityDir, 'AlerteStopReceiver.java'), alerteStopReceiverContent);
fs.writeFileSync(path.join(mainActivityDir, 'AlerteService.java'), alerteServiceContent);
console.log('[patch-android] AlerteManager.java / AlerteStopReceiver.java / AlerteService.java ecrits.');

/* ---------- MonLangageService.java : execution en arriere-plan ---------- */
// Service premier-plan qui heberge sa PROPRE WebView, creee par code et jamais
// attachee a un ecran (headless) -- distincte de celle de MainActivity. Elle charge
// le meme www/index.html (donc le meme interpreteur MonLangage complet, avec les
// memes fonctions globales dont executerScriptExterne(), ajoutee cote index.html).
// Comme cette WebView n'est liee a aucune Activity, elle survit a la fermeture de
// l'interface : tant que le Service est en vie (notification premiere-plan obligatoire
// depuis Android 8+, comme celle de Termux), un script en cours continue de tourner.
//
// Choix retenu (Option "2a") : chaque script envoye via ACTION_RUN est une execution
// INDEPENDANTE. executerScriptLocal() (dans index.html) reinitialise scopes/fonctions/modules a
// chaque appel -- donc deux scripts envoyes au service ne partagent PAS leurs
// variables/fonctions entre eux, exactement comme s'ils avaient ete lances separement
// depuis l'editeur. Un seul script peut neanmoins contenir une boucle infinie ou un
// traitement long : il continue de tourner en arriere-plan jusqu'a sa fin ou jusqu'a
// l'arret du service. Pendant cette execution, un PARTIAL_WAKE_LOCK est tenu par le
// service afin que les timers JavaScript de fonctions comme attendre() continuent a
// progresser meme ecran eteint / en mode Doze. Le verrou est libere des la fin du script.
//
// exported="true" sur la declaration <service> (AndroidManifest.xml) : n'importe
// quelle app externe, ou un "adb shell am start-service" / "am start-service" depuis
// un terminal (Termux y compris), peut envoyer une commande ou arreter le service --
// meme principe que RUN_COMMAND de Termux. Exemple d'appel externe :
//   am start-service -n ${appId}/.MonLangageService \\
//       -a ${appId}.action.RUN --es script "afficher('salut')"
//   am start-service -n ${appId}/.MonLangageService -a ${appId}.action.STOP
const monLangageServiceContent = `package ${appId};

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import java.util.ArrayDeque;
import java.util.Deque;
import org.json.JSONObject;

public class MonLangageService extends Service {

    public static final String ACTION_START = "${appId}.action.START";
    public static final String ACTION_RUN   = "${appId}.action.RUN";
    public static final String ACTION_CANCEL_SCRIPT = "${appId}.action.CANCEL_SCRIPT";
    public static final String ACTION_STOP  = "${appId}.action.STOP";
    public static final String EXTRA_SCRIPT = "script";

    private static final String CHANNEL_ID = "monlangage_service";
    private static final int NOTIF_ID_SERVICE = 9001;
    private static final String PREFS_NAME = "monlangage_service_prefs";

    private WebView webView;
    private boolean webViewPrete = false;
    private boolean scriptActif = false;
    private int compteurExecutions = 0;
    // Pose par arreter.service.arriere() cote MLG lorsqu'un script demande l'arret du
    // service. Lu UNE SEULE FOIS, a la toute fin naturelle du script qui l'a demande
    // (dans terminerScript ci-dessous) : si le script plante avant d'atteindre cette
    // commande, le drapeau n'est jamais pose et le service reste actif comme avant.
    private volatile boolean arretApresScriptDemande = false;

    // Garde le CPU eveille pendant un script actif, y compris pendant attendre(...).
    // Un foreground service seul ne garantit pas que les timers JavaScript continuent
    // normalement lorsque l'ecran est eteint / que Doze suspend le CPU.
    private PowerManager.WakeLock wakeLockScript;

    private void acquerirWakeLockScript() {
        if (wakeLockScript != null && wakeLockScript.isHeld()) return;
        PowerManager gestionnaire = (PowerManager) getSystemService(POWER_SERVICE);
        if (gestionnaire == null) return;
        wakeLockScript = gestionnaire.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            getPackageName() + ":MonLangageScript"
        );
        wakeLockScript.setReferenceCounted(false);
        wakeLockScript.acquire();
    }

    private void libererWakeLockScript() {
        if (wakeLockScript != null && wakeLockScript.isHeld()) {
            try { wakeLockScript.release(); } catch (Exception ignored) {}
        }
        wakeLockScript = null;
    }
    // Scripts recus (via envoyerScriptService() ou depuis l'exterieur) avant que la
    // WebView headless ait fini de charger index.html : mis en attente, executes des
    // que webViewPrete passe a vrai.
    private final Deque<String> enAttente = new ArrayDeque<>();

    @Override
    public void onCreate() {
        super.onCreate();
        // Une NOUVELLE instance du service n'execute aucun script. Si le service a ete tue par
        // Android en plein script (memoire faible, application arretee de force...), le drapeau
        // "script_actif" est reste a vrai dans les preferences : l'interface croirait alors
        // qu'un script tourne encore en arriere-plan (bouton RUN grise, message "Script en
        // cours") alors que l'utilisateur n'a rien lance. On le remet donc a zero ici.
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit()
            .putBoolean("script_actif", false).remove("execution_active_id").apply();
        creerCanalNotification();
        creerWebViewHeadless();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        startForeground(NOTIF_ID_SERVICE, construireNotification("En veille"));

        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            arreter();
            return START_NOT_STICKY;
        } else if (ACTION_CANCEL_SCRIPT.equals(action)) {
            annulerScript();
        } else if (ACTION_RUN.equals(action) && intent != null) {
            String script = intent.getStringExtra(EXTRA_SCRIPT);
            // Un seul script a la fois. Une deuxieme pression sur FOND ne met pas un second
            // script en file d'attente et ne cree donc pas une deuxieme execution.
            if (script != null && !script.isEmpty() && !scriptActif) {
                // Reserve immediatement l'unique emplacement d'execution, meme si la WebView
                // est encore en chargement. Cela ferme la fenetre ou deux pressions FOND
                // successives pourraient sinon mettre deux scripts en file d'attente.
                compteurExecutions++;
                int idExecution = compteurExecutions;
                scriptActif = true;
                acquerirWakeLockScript();
                getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit()
                    .putBoolean("script_actif", true)
                    .putInt("execution_active_id", idExecution)
                    .apply();
                if (webViewPrete) executerScript(script);
                else enAttente.addLast(script);
            } else if (scriptActif) {
                mettreAJourNotification("Script en cours");
            }
        }
        // ACTION_START (ou intent relance par le systeme apres un kill) : la WebView se
        // charge dans onCreate(), rien d'autre a faire ici.
        return START_STICKY;
    }

    private void creerWebViewHeadless() {
        webView = new WebView(this);
        webView.getSettings().setJavaScriptEnabled(true);
        webView.getSettings().setDomStorageEnabled(true);
        webView.addJavascriptInterface(new ServiceJavascriptBridge(), "MonLangageServiceNative");
        // Le moteur MLG utilise exactement la meme implementation native que MainActivity.
        // activity=null signifie que la WebView est headless : les capacites non-UI restent
        // disponibles et les actions qui exigent une interface utilisent le repli notification.
        webView.addJavascriptInterface(new MonLangageBridge(this, null), "MonLangage");
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                webViewPrete = true;
                mettreAJourNotification("En veille");
                while (!enAttente.isEmpty()) executerScript(enAttente.pollFirst());
            }
        });
        // Meme contenu que MainActivity (public/index.html, synchronise par
        // "npx cap sync android" dans les assets de l'app).
        webView.loadUrl("file:///android_asset/public/index.html");
    }

    private void executerScript(String script) {
        if (!scriptActif) {
            compteurExecutions++;
            int idExecution = compteurExecutions;
            scriptActif = true;
            acquerirWakeLockScript();
            getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit()
                .putBoolean("script_actif", true)
                .putInt("execution_active_id", idExecution)
                .apply();
        }
        int idExecution = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
            .getInt("execution_active_id", compteurExecutions);
        mettreAJourNotification("Execution #" + idExecution + " en cours...");

        String scriptEchappe = JSONObject.quote(script);
        String js = "window.executerScriptExterne && window.executerScriptExterne(" + scriptEchappe + ");";
        // La fonction JS est async : le callback d'evaluateJavascript() ne doit PAS etre
        // utilise pour declarer la fin de l'execution, car il recoit immediatement le Promise.
        // La WebView appelle MonLangageServiceNative.executionTerminee(...) uniquement apres
        // le vrai retour de executerScriptExterne(). Cette fonction execute le meme moteur MLG
        // mais sans les marqueurs/invite de la console visible : MainActivity les recree a la
        // fin pour conserver exactement le comportement historique de la console.
        webView.evaluateJavascript(js, resultatBrut -> {
            // Rien : la fin reelle est signalee par le pont JS ci-dessus.
        });
    }

    private void terminerScript(String resultat) {
        if (!scriptActif) return;
        int idExecution = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
            .getInt("execution_active_id", compteurExecutions);
        scriptActif = false;
        libererWakeLockScript();
        sauvegarderResultat(idExecution, resultat);
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit()
            .putBoolean("script_actif", false)
            .remove("execution_active_id")
            .apply();
        afficherNotificationResultat(idExecution, resultat);
        // arreter.service.arriere() : le script qui vient de finir a demande l'arret --
        // on le fait maintenant (resultat deja publie/notifie), au lieu de repasser en
        // veille. Le drapeau est consomme ici, une seule fois.
        if (arretApresScriptDemande) {
            arretApresScriptDemande = false;
            arreter();
            return;
        }
        mettreAJourNotification("En veille");
    }

    private void annulerScript() {
        if (!scriptActif || webView == null || !webViewPrete) return;
        webView.evaluateJavascript("window.arreterExecutionExterne && window.arreterExecutionExterne();", null);
    }


    private class ServiceJavascriptBridge {
        @android.webkit.JavascriptInterface
        public void executionTerminee(String resultat) {
            runOnMainThread(() -> terminerScript(resultat == null ? "" : resultat));
        }

        // Appelee par arreter.service.arriere() cote MLG quand ce code tourne DANS le
        // service (script lance via le bouton FOND, execute dans la webview headless). Ne fait que
        // poser le drapeau -- ne detruit surtout pas la webview ici : on est en plein
        // milieu de l'appel JS qui vient de faire ce call, la detruire maintenant
        // reviendrait a couper la branche sur laquelle ce meme script est assis.
        // L'arret reel a lieu plus tard, dans terminerScript(), une fois le script
        // reellement termine.
        @android.webkit.JavascriptInterface
        public void demanderArretApresScript() {
            arretApresScriptDemande = true;
        }
    }

    private void runOnMainThread(Runnable action) {
        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) action.run();
        else new android.os.Handler(android.os.Looper.getMainLooper()).post(action);
    }

    // evaluateJavascript() renvoie la valeur JS encodee en JSON (donc entre guillemets,
    // \\n echappes, etc.) -- on la redecode en texte brut lisible.
    private String decoderResultatJs(String brut) {
        if (brut == null || "null".equals(brut)) return "";
        try {
            return new JSONObject("{\\"r\\":" + brut + "}").getString("r");
        } catch (Exception e) {
            return brut;
        }
    }

    private void sauvegarderResultat(int idExecution, String resultat) {
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        prefs.edit()
            .putString("resultat_" + idExecution, resultat)
            .putString("dernier_resultat", resultat == null ? "" : resultat)
            .putInt("dernier_id", idExecution)
            .apply();
    }

    private void arreter() {
        scriptActif = false;
        libererWakeLockScript();
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit()
            .putBoolean("script_actif", false).remove("execution_active_id").apply();
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        stopForeground(true);
        stopSelf();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // Retirer MonLangage des applications recentes ne doit pas detruire le service.
        // START_STICKY + absence de stopSelf() permet au moteur de continuer.
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        // Le service disparait : plus aucun script ne peut tourner. On ne laisse jamais un
        // drapeau "script_actif" perime derriere nous (voir onCreate ci-dessus).
        libererWakeLockScript();
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit()
            .putBoolean("script_actif", false).remove("execution_active_id").apply();
        if (webView != null) { webView.destroy(); webView = null; }
        super.onDestroy();
    }

    private void creerCanalNotification() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager gestionnaire = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        NotificationChannel canal = new NotificationChannel(
            CHANNEL_ID, "MonLangage (arriere-plan)", NotificationManager.IMPORTANCE_LOW);
        gestionnaire.createNotificationChannel(canal);
    }

    // Notification premiere-plan permanente, avec bouton "Arreter" -- meme principe que
    // le bouton "Arreter" de la notification "Applis actives" de Termux.
    private Notification construireNotification(String texte) {
        Intent stopIntent = new Intent(this, MonLangageService.class);
        stopIntent.setAction(ACTION_STOP);
        PendingIntent stopPending = PendingIntent.getService(
            this, 0, stopIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification.Builder constructeur = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this);

        Intent ouvrirApp = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent contenuIntent = ouvrirApp != null
            ? PendingIntent.getActivity(this, 0, ouvrirApp, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE)
            : null;

        constructeur.setContentTitle("MonLangage actif")
                    .setContentText(texte)
                    .setSmallIcon(android.R.drawable.ic_dialog_info)
                    .setOngoing(true)
                    .addAction(0, "Arreter", stopPending);
        if (contenuIntent != null) constructeur.setContentIntent(contenuIntent);
        return constructeur.build();
    }

    private void mettreAJourNotification(String texte) {
        NotificationManager gestionnaire = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        gestionnaire.notify(NOTIF_ID_SERVICE, construireNotification(texte));
    }

    // Notification separee (pas la notification permanente) qui affiche le resultat
    // d'une execution terminee -- l'utilisateur peut la balayer sans arreter le service.
    private void afficherNotificationResultat(int idExecution, String resultat) {
        NotificationManager gestionnaire = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        String apercu = resultat == null || resultat.isEmpty() ? "(aucune sortie)" : resultat;

        Notification.Builder constructeur = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this);
        constructeur.setContentTitle("MonLangage -- execution #" + idExecution + " terminee")
                    .setSmallIcon(android.R.drawable.ic_dialog_info)
                    .setAutoCancel(true)
                    .setStyle(new Notification.BigTextStyle().bigText(apercu))
                    .setContentText(apercu);
        gestionnaire.notify(NOTIF_ID_SERVICE + idExecution, constructeur.build());
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
`;

fs.writeFileSync(path.join(mainActivityDir, 'MonLangageService.java'), monLangageServiceContent);
console.log('[patch-android] MonLangageService.java ecrit.');

/* ---------- 4) android/app/build.gradle : versionCode qui change a chaque build ---------- */
// "cap add android" regenere systematiquement build.gradle avec versionCode 1 fige. Sans
// versionCode different a chaque build, Android refuse d'installer la nouvelle APK par-dessus
// l'ancienne (protection anti-downgrade) et Yannick doit desinstaller l'app avant chaque
// nouvelle install manuelle. GITHUB_RUN_NUMBER augmente automatiquement de 1 a chaque
// execution du workflow (fourni par GitHub Actions) : utilise comme versionCode, il garantit
// une valeur toujours strictement croissante. En dehors de la CI (test local), on retombe sur
// l'horodatage courant en secondes (croissant lui aussi, largement sous la limite Android de
// 2 100 000 000).
const buildGradlePath = path.join('android', 'app', 'build.gradle');
let buildGradle = fs.readFileSync(buildGradlePath, 'utf8');
const nouveauVersionCode = parseInt(process.env.GITHUB_RUN_NUMBER, 10) || Math.floor(Date.now() / 1000);
const nouveauVersionName = "1.0." + nouveauVersionCode;
buildGradle = buildGradle.replace(/versionCode\s+\d+/, 'versionCode ' + nouveauVersionCode);
buildGradle = buildGradle.replace(/versionName\s+"[^"]*"/, 'versionName "' + nouveauVersionName + '"');
fs.writeFileSync(buildGradlePath, buildGradle);
console.log('[patch-android] android/app/build.gradle : versionCode=' + nouveauVersionCode + ' versionName=' + nouveauVersionName + '.');


