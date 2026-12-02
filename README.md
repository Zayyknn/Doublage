# Studio Rythmo

*À toi de jouer, la bande défile.*

Un studio de doublage maison, façon bande rythmo. Tu mets n'importe quelle vidéo (extrait, épisode, film) :
les voix d'origine sont retirées et l'ambiance reste (musique, bruits). Studio Rythmo détecte **combien de personnes
parlent** et qui dit quoi, puis affiche **une bande rythmo de couleur par personnage**. Le texte défile et passe
sous la barre de synchro rouge au moment exact où il faut le dire. Chacun enregistre ses répliques, filmé à la webcam,
et Studio Rythmo monte la vidéo finale.

Le moteur tourne sur ton PC (idéalement avec une carte NVIDIA) ; l'interface s'ouvre dans sa fenêtre, et aussi
depuis n'importe quel navigateur (elle s'installe comme une appli sur le téléphone).

## Les onglets

- **Jouer** : tes scènes rangées par film, comme sur Netflix (affiche, grande image, logo, extraits). Choisis une scène,
  choisis ton personnage, **● Enregistrer**.
- **Préparer** : ajoute une ou plusieurs vidéos d'un coup. Pour chacune : séparation voix / ambiance, repérage de chaque
  mot, détection de qui parle, et la fiche du film trouvée toute seule d'après le nom du fichier (« Iron Man »,
  « Harry Potter 4 »). Corrige le texte ou les personnages si besoin, puis crée la scène dans la Bibliothèque.
- **Bibliothèque** : toutes tes scènes, rangées par film.
- **Réglages** : fond de l'accueil, fiches des films, apparence, téléphone, mises à jour.

Conseils : mettez des écouteurs (sinon le micro capte l'ambiance). Sur téléphone, le micro du navigateur ne fonctionne
qu'avec l'adresse https « Accès depuis partout ».

## Ce qui est combiné

| Brique | Projet open source | Ce qu'elle apporte |
|---|---|---|
| Moteur d'origine (import, transcription) | [VideoLingo](https://github.com/Huanshere/VideoLingo) (Apache 2.0) | La base du moteur |
| Transcription au mot près | Qwen3-ASR (MLX sur Mac) | Une bande bien calée |
| Qui parle quand | sherpa-onnx (Apache 2.0) + pyannote segmentation 3.0 (MIT) + 3D-Speaker (Apache 2.0) | Une bande par personnage, sans compte ni clé |
| Retrait des voix | Mel-RoFormer via audio-separator (MIT), Demucs (Meta, MIT) en repli | L'ambiance d'origine reste sous ta voix |
| Fiches des films | Wikipédia, Wikidata, Cinemeta / Metahub | Affiche, image HD, logo et catégories, sans clé |

La charte graphique (logo, couleurs, polices) est dans `brand/` : ouvre `brand/charte.html`.

## Installation


Télécharge la dernière version dans **Releases** (colonne de droite sur GitHub) :

- **Windows** : `StudioRythmo-Setup.exe` → l'assistant installe tout (l'application et son moteur), crée l'icône sur le Bureau.
- **Mac** (puce Apple M1, M2, M3, M4…) : `StudioRythmo-Mac.dmg` → glisse Studio Rythmo dans Applications. Au premier lancement,
  le moteur s'installe avec une barre de progression (10 à 20 minutes, une seule fois).

Studio Rythmo s'ouvre ensuite dans sa propre fenêtre. Pour l'utiliser depuis un téléphone : Réglages → Téléphone.

L'application n'est pas signée par un certificat payant. La première fois :
- Windows affiche « Windows a protégé votre ordinateur » → **Informations complémentaires → Exécuter quand même** ;
- macOS refuse de l'ouvrir → **Réglages Système → Confidentialité et sécurité → Ouvrir quand même**.

Prévoir environ 15 Go d'espace libre. Une carte NVIDIA (PC) ou une puce Apple (Mac) accélère beaucoup.

### Publier une nouvelle version

Onglet **Actions** → « Applications Windows et Mac » → **Run workflow**, avec le numéro de version.
GitHub construit l'installateur Windows et le .dmg Mac, puis les publie dans Releases.

### Sans installateur (développeurs)

`Lancer-JoueTaReplique.bat` (Windows), `Lancer-JoueTaReplique.command` (Mac) ou `./lancer-jouetareplique.sh` (Linux) depuis le code source.

## Mot de passe

Sur l'ordinateur lui-même, aucun mot de passe n'est demandé. Depuis un téléphone ou un autre appareil,
le mot de passe affiché dans l'assistant (et dans la fenêtre noire) est demandé une fois.
Il est rangé dans `.doublage_password` ; modifie ce fichier ou la variable `DOUBLAGE_MOT_DE_PASSE` pour le changer.

## Bon à savoir

- Une vidéo à la fois. Tu peux fermer la page pendant le traitement : il continue sur le PC.
- Tes scènes sont rangées dans le dossier `studio/` des données de l'appli.
- Port différent : variable `DOUBLAGE_PORT`.

## Licence

Apache 2.0, comme VideoLingo dont ce projet est dérivé (voir `LICENSE` et `NOTICE`).
Le README d'origine de VideoLingo est conservé dans `README.videolingo.md`.
