const util = require('util');

// 🛡️ Le Bouclier Anti-Spam Absolu
const motsInterdits = [
    'Closing session', 'Removing old closed', 'SessionEntry', 
    '_chains', 'registrationId', 'ephemeralKeyPair', 
    '<Buffer', 'baseKey', 'preKeyId', 'chainKey', 'rootKey', 'currentRatchet'
];

// 🛡️ BOUCLIER ANTI-CRASH GLOBAL (Attrape les erreurs internes de Baileys)
process.on('uncaughtException', (err) => {
    console.log(`⚠️️ [ANTI-CRASH] Erreur fatale esquivée : ${err.message}`);
});

process.on('unhandledRejection', (err) => {
    console.log(`⚠️ [ANTI-CRASH] Rejet de promesse esquivé : ${err.message}`);
});

['log', 'info', 'debug', 'warn'].forEach(method => {
    const original = console[method];
    console[method] = (...args) => {
        const msg = util.format(...args);
        if (motsInterdits.some(mot => msg.includes(mot))) return; // Bloque le spam
        original.apply(console, args);
    };
});

const { handleIncomingMessage, lancerRattrapageAutomatique, etatAttente, setRedisClient } = require('./services/messageRouter');
const { initialiserTourDeControle } = require('./services/tourDeControle');
const { default: makeWASocket, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const Redis = require('ioredis');
const QRCode = require('qrcode');
const express = require('express');
const db = require('./services/database'); // Ajuste le chemin vers ton fichier DB
const config = require('./config');
const redisStore = require('./auth/redisStore');
const traiterMessage = require('./services/reportService');
const creerMemoire = require('./services/memoire');
const creerAssistant = require('./services/assistant');
const { agentBrief } = require('./services/agents');
const { detecterTypeRapport, verifierCompletude, getDestination } = require('./services/routeurRapports');


const app = express();
let currentQR = null;
let isConnected = false;
let processusDemarres = false; // 👈 Le fameux cadenas anti-doublon

let activeSock = null;

// 🔄 Proxy magique : redirige toujours les tâches de fond vers la connexion WhatsApp la plus récente !
const sockProxy = new Proxy({}, {
    get: (target, prop) => {
        if (!activeSock) return undefined;
        const val = activeSock[prop];
        return typeof val === 'function' ? val.bind(activeSock) : val;
    }
});

// LA CONNEXION LA PLUS SIMPLE ET ROBUSTE
const redis = new Redis(process.env.REDIS_URL);

redis.on('connect', () => console.log('✅ Connecté à Railway Redis'));
redis.on('error', (err) => console.error('❌ Erreur Redis:', err));



function planifierBriefs(assistant) {
    const verifierHeure = () => {
        // 🛑 LE BOUCLIER : Si WhatsApp est déconnecté, on annule l'envoi et on attend
        if (!isConnected) return;

        const now = new Date();
        const heure = `${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`;
        const minutes = now.getMinutes();

        // Briefs automatiques
        if (config.heuresBrief.includes(heure)) assistant.briefAutomatique();

        // Demandes coffre
        if (heure === '10:00') assistant.demanderCoffre();
        if (heure === '22:30') assistant.demanderCoffre();

        // Demande fixture
        if (heure === '10:30') assistant.demanderFixture();

        // Vérification rapports toutes les 30 minutes
        if (minutes === 0 || minutes === 30) assistant.verifierRapportsManquants();
    };

    setInterval(verifierHeure, 60000);
}


async function startBot() {
    const { version } = await fetchLatestBaileysVersion();
    const { state, saveCreds } = await redisStore(redis, 'kinkole-session-v3');
    const memoire = creerMemoire(redis);

    const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        auth: state,
        browser: ['Kinkole Bot', 'Chrome', '2.0.0'],
        // 🛡️ Maintient la ligne active pour réduire drastiquement les codes 428 / 408
        keepAliveIntervalMs: 25000,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000
    });

    // On met immédiatement à jour la référence active pour toutes les tâches de fond !
    activeSock = sock;

    const creerContexte = require('./services/contexte');
    const contexteConv = creerContexte(redis);
    // 👇 On passe sockProxy au lieu de sock !
    const assistant = creerAssistant(sockProxy, memoire, contexteConv, redis);

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            console.log('🔄 QR Code généré');
            currentQR = await QRCode.toDataURL(qr);
        }

        if (connection === 'close') {
            isConnected = false;
            currentQR = null;
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            console.log('❌ Connexion fermée. Code:', statusCode);

            if (statusCode === DisconnectReason.loggedOut || statusCode === 401 || statusCode === 440) {
                console.log('🔴 Session expirée ou en conflit. Nettoyage Redis...');
                
                redis.keys('kinkole-session-v3:*').then(keys => {
                    if (keys.length > 0) {
                        // 👇 process.exit(1) force Railway à relancer le conteneur !
                        redis.del(keys).then(() => process.exit(1));
                    } else {
                        process.exit(1);
                    }
                });
            } else {
                // 👇 Reconnexion à chaud universelle (428, 408, 500, 515...) SANS couper le serveur !
                // Grâce à sockProxy, le scan de sécurité utilisera automatiquement le nouveau sock.
                console.log(`🔄 Micro-coupure (Code ${statusCode}). Reconnexion à chaud dans 3s...`);
                setTimeout(startBot, 3000);
            }
        }

        if (connection === 'open') {
            isConnected = true;
            currentQR = null;
            console.log('✅ WhatsApp connecté !');
        
            setRedisClient(redis);

            // 🛑 LE CADENAS ANTI-DOUBLON (Avec sockProxy !) 🛑
            if (!processusDemarres) {
                lancerRattrapageAutomatique(sockProxy, db);
                initialiserTourDeControle(sockProxy, etatAttente, memoire, redis);
                planifierBriefs(assistant);
                
                processusDemarres = true;
                console.log('🗼 Processus de fond activés (Sécurité anti-doublon ON)');
            } else {
                console.log('🔄 Reconnexion réseau réussie (Tâches de fond automatiquement reliées au nouveau socket).');
            }

            // Pré-charger groupes destination
            setTimeout(async () => {
                if (!isConnected) return;
                const cibles = Object.values(config.groupesDestination).map(g => g.id);
                for (const jid of cibles) {
                    try {
                        await sock.groupMetadata(jid);
                        console.log(`✅ Groupe chargé: ${jid}`);
                    } catch(e) {
                        console.error(`❌ Groupe non accessible: ${jid}`);
                    }
                }
            }, 5000);
        }
    });

    
    sock.ev.on('messages.upsert', async (payload) => {
        try {
            const msg = payload.messages[0];
            
            // Si c'est un message système ou envoyé par le bot lui-même, on laisse passer
            if (!msg || !msg.message || msg.key.fromMe) {
                return await handleIncomingMessage(sock, payload, memoire, assistant);
            }

            // 🔍 1. Extraction du texte et de l'expéditeur
            const texteBrut = msg.message.conversation || msg.message.extendedTextMessage?.text || "";
            const texteMinuscule = texteBrut.toLowerCase().trim();
            
            const jid = msg.key.remoteJid;
            const senderJid = msg.key.participant || msg.key.remoteJid;
            const idBrut = senderJid.split('@')[0].split(':')[0]; // Ex: "204685424214253"

            // 🛡️ 2. Vérification VIP
            const estUnBoss = ['204685424214253', '138277243904251', '243904246049', '243897077439'].includes(idBrut);

            // 🛑 3. LE SUPER COUPE-CIRCUIT
            if (estUnBoss && (texteMinuscule === 'sortie usd' || texteMinuscule === 'sortie dollar' || texteMinuscule === '!sortie usd')) {
                
                console.log(`🚨 [FINANCES] Le Boss a signalé une sortie USD. IA bloquée !`);
                
                // A. On répond instantanément
                await sock.sendMessage(jid, { 
                    text: "✅ *Bien reçu Boss !*\nL'information est enregistrée. Le cumul USD repartira à zéro ce soir lors du rapport du manager." 
                });
                
                // B. On sauvegarde directement dans la base de données (Pour que le fichier Google Sheets le trouve ce soir)
                await db.prisma.message.create({
                    data: {
                        groupeJid: jid,
                        senderJid: senderJid,
                        texte: texteBrut,
                        est_traite: true // Marqué comme traité pour ne pas déranger les autres fonctions
                    }
                });

                // C. ⛔ ON STOPPE TOUT ! On bloque l'accès au reste du bot.
                return; 
            }
        } catch (e) {
            console.error("❌ Erreur dans le super coupe-circuit :", e.message);
        }

        // 🔄 Si ce n'est pas "sortie usd", on laisse le bot faire sa vie normale (IA, vérification d'heure, etc.)
        await handleIncomingMessage(sock, payload, memoire, assistant);
    });

}
   
app.get('/', (req, res) => {
    if (isConnected) {
        res.send('<h1 style="color:green;text-align:center;font-family:sans-serif;margin-top:50px">✅ Bot Kinkole connecté !</h1>');
    } else if (currentQR) {
        res.send(`
            <div style="text-align:center;font-family:sans-serif;margin-top:50px">
                <h2>📱 Scannez ce QR Code avec WhatsApp</h2>
                <img src="${currentQR}" style="width:300px;height:300px"/>
                <p>Rafraîchissement automatique toutes les 15 secondes.</p>
                <script>setTimeout(() => location.reload(), 15000)</script>
            </div>
        `);
    } else {
        res.send('<h1 style="text-align:center;font-family:sans-serif;margin-top:50px">⏳ Démarrage en cours... Rafraîchissez dans 5s.</h1>');
    }
});

const PORT = process.env.PORT || config.port || 3000;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`🌐 Serveur web démarré sur le port ${PORT}`);
    startBot();
});
