use std::collections::HashMap;

use axum::extract::rejection::{JsonRejection, PathRejection};
use axum::extract::{FromRequestParts, Path, Query, State};
use axum::http::header::AUTHORIZATION;
use axum::http::request::Parts;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use chrono::{Datelike, NaiveDateTime, Timelike, Utc};
use hex::encode as hex_encode;
use rand::RngCore;
use sha2::{Digest, Sha256};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::mysql::MySqlPool;
use sqlx::{MySql, QueryBuilder, Transaction};

use crate::db::{
    AdminUser, AuthUser, Friend, FriendRequestRow, GameMove, GameType, PlayerRating, PlayerReport,
    RatingChange, Session, SessionPlayer, User, UserProfile,
};

pub const CONNECT_FOUR: &str = "connect-four";
const ROWS: usize = 6;
const COLS: usize = 7;
const SIDES: [&str; 2] = ["red", "yellow"];

/// Startwert und Grenzen der Elo-Zahl. Ein Reset setzt auf `DEFAULT_RATING`.
const DEFAULT_RATING: i32 = 1000;
const MIN_RATING: i32 = 100;
const MAX_RATING: i32 = 4000;
/// Elo-K-Faktor. 32 ist der uebliche Wert fuer Vereinsspieler.
const RATING_K: f64 = 32.0;

/// Brett als [Zeile][Spalte]; der Wert ist der Index in `SIDES`.
type Board = [[Option<usize>; COLS]; ROWS];

/// Spalten einer Sitzung fuer [`Session`].
///
/// `metadata_json` traegt die Felder, fuer die es keine Spalte gibt: Pausen,
/// Abbruchgrund, Siegerseite sowie die Kennzeichen `demo` und `ad_hoc`.
/// `JSON_EXTRACT` liefert SQL NULL, wenn der Schluessel fehlt - genau das
/// brauchen die Leserouten, um "kein Pausenbeginn" von "Pause vor 0 ms" zu
/// unterscheiden.
///
/// `DATE_FORMAT(..., '%Y-%m-%dT%H:%i:%sZ')` haengt das `Z` an: die Spalten sind
/// `DATETIME` (UTC via `UTC_TIMESTAMP()`), und ohne Zone wuerde der Browser die
/// UTC-Zeit als Ortszeit lesen.
///
/// Die `CAST(... AS CHAR)` sind noetig, weil `JSON_EXTRACT` und `DATE_FORMAT`
/// bei MySQL einen JSON- bzw. BLOB-Typ melden, den sqlx nicht in `String`
/// umwandeln kann.
const SESSION_COLUMNS: &str = "
    SELECT s.id,
           gt.id AS game_type_id,
           gt.name AS game_type,
           s.host_id,
           s.outcome,
           CAST(JSON_UNQUOTE(JSON_EXTRACT(s.metadata_json, '$.winner_side')) AS CHAR)
               AS winner_side,
           CAST(DATE_FORMAT(s.started_at, '%Y-%m-%dT%H:%i:%sZ') AS CHAR) AS started_at,
           CAST(DATE_FORMAT(s.finished_at, '%Y-%m-%dT%H:%i:%sZ') AS CHAR) AS finished_at,
           s.duration_ms,
           CAST(JSON_UNQUOTE(JSON_EXTRACT(s.metadata_json, '$.paused_at')) AS CHAR)
               AS paused_at,
           COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(s.metadata_json, '$.paused_ms')) AS SIGNED), 0)
               AS paused_ms,
           CAST(JSON_UNQUOTE(JSON_EXTRACT(s.metadata_json, '$.abort_reason')) AS CHAR)
               AS abort_reason,
           CAST(JSON_UNQUOTE(JSON_EXTRACT(s.metadata_json, '$.surrendered_by')) AS UNSIGNED)
               AS surrendered_by,
           -- Bools als Zahl: `CAST('true' AS SIGNED)` waere 0, deshalb der
           -- Vergleich mit TRUE statt eines Casts.
           IF(JSON_EXTRACT(s.metadata_json, '$.demo') = TRUE, 1, 0) AS demo,
           IF(JSON_EXTRACT(s.metadata_json, '$.ad_hoc') = TRUE, 1, 0) AS ad_hoc,
           IF(JSON_EXTRACT(s.metadata_json, '$.friendly') = TRUE, 1, 0) AS friendly,
           s.metadata_json
    FROM game_sessions s
    JOIN game_types gt ON gt.id = s.game_type_id
";

/* ------------------------------------------------------------------- Fehler */

#[derive(Debug)]
pub enum ApiError {
    BadRequest(String),
    NotFound(String),
    Unauthorized(String),
    Forbidden(String),
    Conflict(String),
    Internal(anyhow::Error),
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, message) = match self {
            ApiError::BadRequest(m) => (StatusCode::BAD_REQUEST, m),
            ApiError::NotFound(m) => (StatusCode::NOT_FOUND, m),
            ApiError::Unauthorized(m) => (StatusCode::UNAUTHORIZED, m),
            ApiError::Forbidden(m) => (StatusCode::FORBIDDEN, m),
            ApiError::Conflict(m) => (StatusCode::CONFLICT, m),
            ApiError::Internal(e) => {
                eprintln!("internal error: {e:#}");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal server error".to_string(),
                )
            }
        };
        (status, Json(json!({ "error": message }))).into_response()
    }
}

fn bad<T>(message: String) -> Result<T, ApiError> {
    Err(ApiError::BadRequest(message))
}

fn internal(e: impl Into<anyhow::Error>) -> ApiError {
    ApiError::Internal(e.into())
}

/* --------------------------------------------------------- Anmeldung, Rechte */

/// Laufzeit eines Tokens. Nach Ablauf muss sich die Person neu anmelden.
const TOKEN_TTL_DAYS: i64 = 7;

/// Angemeldete Person plus die Rechte aus `v_user_permissions`.
///
/// Der Extraktor liest die Rechte bei jeder Anfrage neu aus der Datenbank.
/// Dadurch wirken Rollen- und Sperraenderungen sofort, ohne dass ein Token
/// erneuert werden muss.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct CurrentUser {
    pub id: u64,
    pub username: String,
    pub role: String,
    pub can_play: bool,
    pub can_create_sessions: bool,
    pub can_manage_users: bool,
    pub can_lock_users: bool,
    pub can_manage_reports: bool,
    pub can_write: bool,
}

impl CurrentUser {
    fn is_admin(&self) -> bool {
        self.role == "admin"
    }

    /// Gesperrte Konten duerfen lesen, aber nichts schreiben.
    fn require_write(&self) -> Result<(), ApiError> {
        if self.can_write {
            Ok(())
        } else {
            Err(ApiError::Forbidden("account is locked".into()))
        }
    }

    /// Jede Rolle darf spielen - aber nur, solange das Konto nicht gesperrt ist.
    fn require_play(&self) -> Result<(), ApiError> {
        self.require_write()?;
        if self.can_play {
            Ok(())
        } else {
            Err(ApiError::Forbidden("role is not allowed to play".into()))
        }
    }

    /// Nur `host` und `admin` legen Sitzungen an.
    fn require_create_sessions(&self) -> Result<(), ApiError> {
        self.require_write()?;
        if self.can_create_sessions {
            Ok(())
        } else {
            Err(ApiError::Forbidden(
                "only hosts and admins may create sessions".into(),
            ))
        }
    }

    /// Administration von Benutzern und Meldungen.
    fn require_admin(&self) -> Result<(), ApiError> {
        self.require_write()?;
        if self.can_manage_users && self.can_lock_users {
            Ok(())
        } else {
            Err(ApiError::Forbidden("admin permission required".into()))
        }
    }

    fn require_manage_reports(&self) -> Result<(), ApiError> {
        self.require_write()?;
        if self.can_manage_reports {
            Ok(())
        } else {
            Err(ApiError::Forbidden("admin permission required".into()))
        }
    }

    /// Der Host einer Sitzung oder ein Admin darf sie steuern.
    fn require_session_manager(&self, session: &Session) -> Result<(), ApiError> {
        self.require_write()?;
        if self.is_admin() || session.host_id == Some(self.id) {
            Ok(())
        } else {
            Err(ApiError::Forbidden(
                "only the host or an admin may manage this session".into(),
            ))
        }
    }
}

/// Liest `Authorization: Bearer <token>`.
fn bearer_token(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(AUTHORIZATION)?.to_str().ok()?;
    let token = value
        .strip_prefix("Bearer ")
        .or_else(|| value.strip_prefix("bearer "))?
        .trim();
    if token.is_empty() { None } else { Some(token) }
}

fn hash_token(token: &str) -> String {
    hex_encode(Sha256::digest(token.as_bytes()))
}

/// Prueft das Bearer-Token gegen `auth_tokens` und laedt die Rechte.
impl FromRequestParts<MySqlPool> for CurrentUser {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        pool: &MySqlPool,
    ) -> Result<Self, Self::Rejection> {
        let token = bearer_token(&parts.headers)
            .ok_or_else(|| ApiError::Unauthorized("missing or invalid bearer token".into()))?;

        sqlx::query_as::<_, CurrentUser>(
            "SELECT v.id, v.username, v.role, v.can_play, v.can_create_sessions,
                    v.can_manage_users, v.can_lock_users, v.can_manage_reports, v.can_write
             FROM auth_tokens t
             JOIN v_user_permissions v ON v.id = t.user_id
             WHERE t.token_hash = ? AND t.expires_at > UTC_TIMESTAMP()",
        )
        .bind(hash_token(token))
        .fetch_optional(pool)
        .await
        .map_err(internal)?
        .ok_or_else(|| ApiError::Unauthorized("invalid or expired token".into()))
    }
}

fn permissions_json(user: &CurrentUser) -> Value {
    json!({
        "can_play": user.can_play,
        "can_create_sessions": user.can_create_sessions,
        "can_manage_users": user.can_manage_users,
        "can_lock_users": user.can_lock_users,
        "can_manage_reports": user.can_manage_reports,
        "can_write": user.can_write,
    })
}

pub(crate) async fn fetch_permissions(pool: &MySqlPool, id: u64) -> Result<CurrentUser, ApiError> {
    sqlx::query_as::<_, CurrentUser>(
        "SELECT id, username, role, can_play, can_create_sessions,
                can_manage_users, can_lock_users, can_manage_reports, can_write
         FROM v_user_permissions WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
    .map_err(internal)?
    .ok_or_else(|| ApiError::NotFound(format!("no user with id {id}")))
}

/// Erzeugt ein neues Bearer-Token. Zurueck kommen Token und Ablaufzeit;
/// gespeichert wird nur der Hash.
pub(crate) async fn issue_token(pool: &MySqlPool, user_id: u64) -> Result<(String, String), ApiError> {
    // Abgelaufene Tokens bei der Gelegenheit aufraeumen.
    sqlx::query("DELETE FROM auth_tokens WHERE expires_at <= UTC_TIMESTAMP()")
        .execute(pool)
        .await
        .map_err(internal)?;

    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    let token = hex_encode(bytes);
    let expires = Utc::now() + chrono::Duration::days(TOKEN_TTL_DAYS);

    sqlx::query("INSERT INTO auth_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
        .bind(hash_token(&token))
        .bind(user_id)
        .bind(expires.naive_utc())
        .execute(pool)
        .await
        .map_err(internal)?;

    Ok((
        token,
        expires.to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
    ))
}

/// Meldet eine Person samt Rollenrechten. Wird von Login, Registrierung und
/// `GET /api/me` benutzt.
fn auth_json(user: &CurrentUser, email: Option<&str>, token: Option<(&str, &str)>) -> Value {
    let mut body = json!({
        "id": user.id,
        "username": user.username,
        "role": user.role,
        "permissions": permissions_json(user),
    });
    if let Some(email) = email {
        body["email"] = json!(email);
    }
    if let Some((token, expires_at)) = token {
        body["token"] = json!(token);
        body["expires_at"] = json!(expires_at);
    }
    body["user"] = body.clone();
    body
}

/* -------------------------------------------------------------------- Routen */

pub fn router() -> Router<MySqlPool> {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/users", get(list_users))
        .route("/api/users/{id}", get(read_user))
        .route("/api/profile/{id}", get(read_user))
        .route("/api/friends", get(list_friends))
        .route("/api/friends/requests", post(send_friend_request))
        .route(
            "/api/friends/requests/{id}/accept",
            post(accept_friend_request),
        )
        .route(
            "/api/friends/requests/{id}/decline",
            post(decline_friend_request),
        )
        .route(
            "/api/friends/requests/{id}",
            delete(cancel_friend_request),
        )
        .route("/api/friends/{id}", delete(remove_friend))
        .route("/api/login", post(login))
        .route("/api/auth/login", post(login))
        .route("/api/users/login", post(login))
        .route("/api/register", post(register))
        .route("/api/auth/register", post(register))
        .route("/api/users/register", post(register))
        .route("/api/signup", post(register))
        .route("/api/logout", post(logout))
        .route("/api/auth/logout", post(logout))
        .route("/api/me", get(me))
        .route("/api/admin/users", get(list_admin_users))
        .route("/api/admin/users/{id}", patch(update_admin_user))
        .route("/api/admin/users/{id}", put(update_admin_user))
        .route("/api/games", get(list_game_types))
        .route("/api/games", post(create_game_type))
        .route("/api/games/{id}", patch(update_game_type))
        .route("/api/games/{id}", put(update_game_type))
        .route("/api/games/{id}", delete(delete_game_type))
        .route("/api/sessions", get(list_sessions))
        .route("/api/sessions", post(create_session))
        .route("/api/sessions/{id}", get(read_session))
        .route("/api/sessions/{id}/pause", post(pause_session))
        .route("/api/sessions/{id}/resume", post(resume_session))
        .route("/api/sessions/{id}/abort", post(abort_session))
        .route("/api/sessions/{id}/surrender", post(surrender_session))
        .route("/api/connect-four/games", get(list_connect_four_games))
        .route(
            "/api/connect-four/games",
            post(record_connect_four_game),
        )
        .route(
            "/api/connect-four/games/{session_id}",
            get(read_connect_four_game),
        )
        .route("/api/games/results", get(list_all_games))
        .route(
            "/api/games/{game_name}/results",
            post(record_board_game),
        )
        .route("/api/demo-data", delete(delete_demo_data))
        .route("/api/ratings", get(list_ratings))
        .route("/api/ratings/{id}", get(read_rating))
        .route("/api/rating-changes", get(list_rating_changes))
        .route(
            "/api/admin/ratings/{id}/reset",
            post(reset_rating),
        )
        .route("/api/reports", get(list_reports))
        .route("/api/reports", post(create_report))
        .route("/api/reports/visualisation", get(report_visualisation))
        .route("/api/reports/{id}", get(read_report))
        .route("/api/reports/{id}", patch(update_report))
        .route("/api/reports/{id}", put(update_report))
        .route("/api/reports/{id}", delete(delete_report))
        .route("/api/reports/{id}/review", post(update_report))
        .route("/api/player-reports", get(list_reports))
        .route("/api/player-reports", post(create_report))
        .route("/api/player-reports/{id}", get(read_report))
        .route("/api/player-reports/{id}", patch(update_report))
        .route("/api/player-reports/{id}", put(update_report))
        .route("/api/player-reports/{id}", delete(delete_report))
        .route("/api/player-reports/{id}/review", post(update_report))
        // Google-/GitHub-Anmeldung. Liegt in einem eigenen Modul, weil der
        // Authorization-Code-Flow eigene Umleitungen statt JSON benutzt.
        .merge(crate::oauth::routes())
}

/// Kennung aus dem Pfad, `game_sessions.id` also eine Zahl.
///
/// Alles andere kann nicht existieren und bekommt deshalb 404 statt 400: Eine
/// unbekannte Kennung ist kein fehlerhafter Aufbau. Praktisch wichtig, weil
/// alte Lesezeichen aus der Zeit vor dem Backend Kennungen wie `s-a1b2c3` im
/// Pfad tragen.
fn session_id(path: Result<Path<String>, PathRejection>) -> Result<u64, ApiError> {
    let Path(raw) = path.map_err(|e| ApiError::BadRequest(e.body_text()))?;
    raw.parse()
        .map_err(|_| ApiError::NotFound(format!("no session with id '{raw}'")))
}

pub async fn health(State(pool): State<MySqlPool>) -> Result<Json<Value>, ApiError> {
    sqlx::query_scalar::<_, i32>("SELECT 1")
        .fetch_one(&pool)
        .await
        .map_err(|e| ApiError::Internal(e.into()))?;
    Ok(Json(json!({ "status": "ok" })))
}

/* ------------------------------------------------------------ Abfragen, Lesen */

/// Aktuelle Zeit als `2026-10-07T06:40:40Z`.
///
/// Von Hand zusammengesetzt statt ueber `format!`: chronos `format` gibt ein
/// `Display`, das beim Umwandeln in `String` panicken kann, wenn die Formatierung
/// scheitert. Hier gibt es nichts zu scheitern, und `now_iso_is_utc` haelt das
/// Format fest.
fn now_iso() -> String {
    let now = Utc::now();
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        now.year(),
        now.month(),
        now.day(),
        now.hour(),
        now.minute(),
        now.second()
    )
}

async fn fetch_session(pool: &MySqlPool, id: u64) -> Result<Option<Session>, ApiError> {
    let sql = format!("{SESSION_COLUMNS} WHERE s.id = ?");
    sqlx::query_as::<_, Session>(&sql)
        .bind(id)
        .fetch_optional(pool)
        .await
        .map_err(|e| ApiError::Internal(e.into()))
}

/// Sitzung oder 404 - fuer Routen, die eine bestimmte Sitzung brauchen.
async fn require_session(pool: &MySqlPool, id: u64) -> Result<Session, ApiError> {
    fetch_session(pool, id)
        .await?
        .ok_or_else(|| ApiError::NotFound(format!("no session with id {id}")))
}

/// Sitzung, die noch laeuft - also `outcome IS NULL`. Beendet heisst hier
/// wirklich beendet: `chk_session_outcome` erlaubt keinen Zustand dazwischen.
async fn require_open_session(pool: &MySqlPool, id: u64) -> Result<Session, ApiError> {
    let session = require_session(pool, id).await?;
    if session.outcome.is_some() {
        return bad(format!("session {id} is already finished"));
    }
    Ok(session)
}

/// Teilnehmer mehrerer Sitzungen in einer Abfrage, gruppiert nach `session_id`.
async fn fetch_players(
    pool: &MySqlPool,
    ids: &[u64],
) -> Result<HashMap<u64, Vec<SessionPlayer>>, ApiError> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let mut qb = QueryBuilder::<MySql>::new(
        "SELECT session_id, seat_index, user_id, side FROM game_session_players WHERE session_id IN (",
    );
    let mut separated = qb.separated(", ");
    for id in ids {
        separated.push_bind(*id);
    }
    qb.push(") ORDER BY session_id, seat_index");

    let rows = qb
        .build_query_as::<SessionPlayer>()
        .fetch_all(pool)
        .await
        .map_err(|e| ApiError::Internal(e.into()))?;

    let mut grouped: HashMap<u64, Vec<SessionPlayer>> = HashMap::new();
    for row in rows {
        grouped.entry(row.session_id).or_default().push(row);
    }
    Ok(grouped)
}

/// Zuege mehrerer Sitzungen in einer Abfrage, gruppiert nach `session_id`.
async fn fetch_moves(
    pool: &MySqlPool,
    ids: &[u64],
) -> Result<HashMap<u64, Vec<GameMove>>, ApiError> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let mut qb = QueryBuilder::<MySql>::new(
        "SELECT session_id, move_index, player_id, move_source, payload,
                timestamp_ms, confidence, frame_ref_id, verified, created_at
         FROM moves WHERE session_id IN (",
    );
    let mut separated = qb.separated(", ");
    for id in ids {
        separated.push_bind(*id);
    }
    qb.push(") ORDER BY session_id, move_index");

    let rows = qb
        .build_query_as::<GameMove>()
        .fetch_all(pool)
        .await
        .map_err(|e| ApiError::Internal(e.into()))?;

    let mut grouped: HashMap<u64, Vec<GameMove>> = HashMap::new();
    for row in rows {
        grouped.entry(row.session_id).or_default().push(row);
    }
    Ok(grouped)
}

fn players_of<'a>(
    grouped: &'a HashMap<u64, Vec<SessionPlayer>>,
    session_id: u64,
) -> &'a [SessionPlayer] {
    grouped.get(&session_id).map(Vec::as_slice).unwrap_or(&[])
}

fn moves_of<'a>(grouped: &'a HashMap<u64, Vec<GameMove>>, session_id: u64) -> &'a [GameMove] {
    grouped.get(&session_id).map(Vec::as_slice).unwrap_or(&[])
}

/// Sitzung als JSON, inklusive Teilnehmenden.
///
/// `demo` und `ad_hoc` sind abgeleitete Kennzeichen aus `metadata_json`: das
/// Fronteninterkennt sie nur als Verweis - Beispieldaten loescht es ueber
/// DELETE /api/demo-data, Ad-hoc-Partien sind solche ohne gehostete Sitzung.
fn session_json(session: &Session, players: &[SessionPlayer]) -> Value {
    json!({
        "id": session.id,
        "game_type": session.game_type,
        "host_id": session.host_id,
        "outcome": session.outcome,
        "winner_side": session.winner_side,
        "started_at": session.started_at,
        "finished_at": session.finished_at,
        "duration_ms": session.duration_ms,
        "paused_at": session.paused_at,
        "paused_ms": session.paused_ms,
        "abort_reason": session.abort_reason,
        "surrendered_by": session.surrendered_by,
        "demo": session.demo != 0,
        "ad_hoc": session.ad_hoc != 0,
        "friendly": session.friendly != 0,
        "players": players,
    })
}

async fn session_json_by_id(pool: &MySqlPool, id: u64) -> Result<Value, ApiError> {
    let session = require_session(pool, id).await?;
    let players = fetch_players(pool, &[id]).await?;
    Ok(session_json(&session, players_of(&players, id)))
}

/* -------------------------------------------------------- Benutzer, Spieltypen */

pub async fn list_users(
    State(pool): State<MySqlPool>,
    _user: CurrentUser,
) -> Result<Json<Value>, ApiError> {
    // Gesperrte Konten verschwinden aus der Auswahl; abgelaufene Sperren
    // erscheinen automatisch wieder, weil die View neu rechnet.
    let users = sqlx::query_as::<_, User>(
        "SELECT u.id, u.username, u.role
         FROM users u
         JOIN v_user_permissions p ON p.id = u.id
         WHERE p.can_play AND p.can_write
         ORDER BY u.id",
    )
    .fetch_all(&pool)
    .await
    .map_err(|e| ApiError::Internal(e.into()))?;
    Ok(Json(json!(users)))
}

/// Öffentliches Profil einer Person.
pub async fn read_user(
    State(pool): State<MySqlPool>,
    _user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
) -> Result<Json<Value>, ApiError> {
    let Path(raw) = id.map_err(|e| ApiError::BadRequest(e.body_text()))?;
    let id: u64 = raw
        .parse()
        .map_err(|_| ApiError::NotFound(format!("no user with id '{raw}'")))?;

    let user = sqlx::query_as::<_, UserProfile>(
        "SELECT id, username, email, role,
                CAST(DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%sZ') AS CHAR) AS created_at
         FROM users WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(&pool)
    .await
    .map_err(|e| ApiError::Internal(e.into()))?
    .ok_or_else(|| ApiError::NotFound(format!("no user with id {id}")))?;

    Ok(Json(json!(user)))
}

/* ------------------------------------------------------- Freunde, Anfragen */

fn friend_json(friend: &Friend) -> Value {
    json!({
        "id": friend.id,
        "username": friend.username,
        "role": friend.role,
        "friends_since": friend.since,
    })
}

fn friend_request_json(row: &FriendRequestRow, direction: &str) -> Value {
    json!({
        "id": row.id,
        "direction": direction,
        "message": row.message,
        "created_at": row.created_at,
        "user": {
            "id": row.user_id,
            "username": row.username,
            "role": row.role,
        },
    })
}

/// Anfrage samt der jeweils anderen Person. `outgoing` waehlt die Richtung:
/// ausgehend zeigt auf die gefragte Person, eingehend auf die fragende.
async fn fetch_friend_request(
    pool: &MySqlPool,
    id: u64,
    outgoing: bool,
) -> Result<FriendRequestRow, ApiError> {
    let join = if outgoing {
        "f.addressee_id"
    } else {
        "f.requester_id"
    };
    let sql = format!(
        "SELECT f.id, u.id AS user_id, u.username, u.role, f.message,
                CAST(DATE_FORMAT(f.created_at, '%Y-%m-%dT%H:%i:%sZ') AS CHAR) AS created_at
         FROM friendships f
         JOIN users u ON u.id = {join}
         WHERE f.id = ?"
    );
    sqlx::query_as::<_, FriendRequestRow>(&sql)
        .bind(id)
        .fetch_optional(pool)
        .await
        .map_err(internal)?
        .ok_or_else(|| ApiError::NotFound(format!("no friend request with id {id}")))
}

/// Freund:innen, eingehende und ausgehende offene Anfragen der angemeldeten
/// Person. Angenommene Zeilen gelten in beide Richtungen.
pub async fn list_friends(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
) -> Result<Json<Value>, ApiError> {
    let friends = sqlx::query_as::<_, Friend>(
        "SELECT u.id, u.username, u.role,
                CAST(DATE_FORMAT(COALESCE(f.responded_at, f.created_at),
                                 '%Y-%m-%dT%H:%i:%sZ') AS CHAR) AS since
         FROM friendships f
         JOIN users u ON u.id = IF(f.requester_id = ?, f.addressee_id, f.requester_id)
         WHERE f.status = 'accepted' AND (f.requester_id = ? OR f.addressee_id = ?)
         ORDER BY u.username",
    )
    .bind(user.id)
    .bind(user.id)
    .bind(user.id)
    .fetch_all(&pool)
    .await
    .map_err(internal)?;

    let incoming = sqlx::query_as::<_, FriendRequestRow>(
        "SELECT f.id, u.id AS user_id, u.username, u.role, f.message,
                CAST(DATE_FORMAT(f.created_at, '%Y-%m-%dT%H:%i:%sZ') AS CHAR) AS created_at
         FROM friendships f
         JOIN users u ON u.id = f.requester_id
         WHERE f.addressee_id = ? AND f.status = 'pending'
         ORDER BY f.created_at DESC",
    )
    .bind(user.id)
    .fetch_all(&pool)
    .await
    .map_err(internal)?;

    let outgoing = sqlx::query_as::<_, FriendRequestRow>(
        "SELECT f.id, u.id AS user_id, u.username, u.role, f.message,
                CAST(DATE_FORMAT(f.created_at, '%Y-%m-%dT%H:%i:%sZ') AS CHAR) AS created_at
         FROM friendships f
         JOIN users u ON u.id = f.addressee_id
         WHERE f.requester_id = ? AND f.status = 'pending'
         ORDER BY f.created_at DESC",
    )
    .bind(user.id)
    .fetch_all(&pool)
    .await
    .map_err(internal)?;

    Ok(Json(json!({
        "friends": friends.iter().map(friend_json).collect::<Vec<Value>>(),
        "incoming": incoming
            .iter()
            .map(|row| friend_request_json(row, "incoming"))
            .collect::<Vec<Value>>(),
        "outgoing": outgoing
            .iter()
            .map(|row| friend_request_json(row, "outgoing"))
            .collect::<Vec<Value>>(),
    })))
}

#[derive(Debug, Deserialize)]
pub struct FriendRequestDto {
    user_id: u64,
    #[serde(default)]
    message: Option<String>,
}

/// Legt eine Freundschaftsanfrage an. Abgelehnte Anfragen werden ersetzt, damit
/// ein erneuter Versuch moeglich bleibt und keine doppelten Zeilen entstehen.
pub async fn send_friend_request(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    payload: Result<Json<FriendRequestDto>, JsonRejection>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    user.require_write()?;
    let Json(dto) = payload.map_err(|e| ApiError::BadRequest(e.body_text()))?;
    if dto.user_id == user.id {
        return bad("Du kannst dir selbst keine Anfrage schicken.".into());
    }

    let target_active = sqlx::query_scalar::<_, bool>(
        "SELECT can_write FROM v_user_permissions WHERE id = ?",
    )
    .bind(dto.user_id)
    .fetch_optional(&pool)
    .await
    .map_err(internal)?
    .ok_or_else(|| ApiError::NotFound(format!("no user with id {}", dto.user_id)))?;
    if !target_active {
        return bad("Das Konto ist gesperrt und kann keine Anfragen beantworten.".into());
    }

    let message = dto
        .message
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if message.is_some_and(|value| value.chars().count() > 255) {
        return bad("message must not exceed 255 characters".into());
    }

    let accepted = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM friendships
         WHERE status = 'accepted'
           AND ((requester_id = ? AND addressee_id = ?)
             OR (requester_id = ? AND addressee_id = ?))",
    )
    .bind(user.id)
    .bind(dto.user_id)
    .bind(dto.user_id)
    .bind(user.id)
    .fetch_one(&pool)
    .await
    .map_err(internal)?;
    if accepted > 0 {
        return Err(ApiError::Conflict("Ihr seid bereits befreundet.".into()));
    }

    let mut tx = pool.begin().await.map_err(internal)?;
    // Eine abgelehnte oder anders gerichtete offene Zeile wird durch die neue
    // Anfrage ersetzt; angenommene Zeilen sind oben schon ausgeschlossen.
    sqlx::query(
        "DELETE FROM friendships
         WHERE status <> 'accepted'
           AND ((requester_id = ? AND addressee_id = ?)
             OR (requester_id = ? AND addressee_id = ?))",
    )
    .bind(user.id)
    .bind(dto.user_id)
    .bind(dto.user_id)
    .bind(user.id)
    .execute(&mut *tx)
    .await
    .map_err(internal)?;

    let insert = sqlx::query(
        "INSERT INTO friendships (requester_id, addressee_id, status, message)
         VALUES (?, ?, 'pending', ?)",
    )
    .bind(user.id)
    .bind(dto.user_id)
    .bind(message)
    .execute(&mut *tx)
    .await
    .map_err(internal)?;
    let id = insert.last_insert_id();
    tx.commit().await.map_err(internal)?;

    let request = fetch_friend_request(&pool, id, true).await?;
    Ok((
        StatusCode::CREATED,
        Json(friend_request_json(&request, "outgoing")),
    ))
}

/// Annahme darf nur die gefragte Person. Andere offene Zeilen zwischen den
/// beiden Konten verschwinden, damit genau eine Freundschaft uebrig bleibt.
pub async fn accept_friend_request(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
) -> Result<Json<Value>, ApiError> {
    user.require_write()?;
    let id = path_id(id)?;
    let row = sqlx::query_as::<_, (u64, u64, String)>(
        "SELECT requester_id, addressee_id, status FROM friendships WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(&pool)
    .await
    .map_err(internal)?
    .ok_or_else(|| ApiError::NotFound(format!("no friend request with id {id}")))?;
    if row.1 != user.id {
        return Err(ApiError::Forbidden(
            "only the addressee may accept this request".into(),
        ));
    }
    if row.2 != "pending" {
        return Err(ApiError::NotFound(format!(
            "no open friend request with id {id}"
        )));
    }

    let mut tx = pool.begin().await.map_err(internal)?;
    sqlx::query(
        "DELETE FROM friendships
         WHERE id <> ? AND status <> 'accepted'
           AND ((requester_id = ? AND addressee_id = ?)
             OR (requester_id = ? AND addressee_id = ?))",
    )
    .bind(id)
    .bind(row.0)
    .bind(row.1)
    .bind(row.1)
    .bind(row.0)
    .execute(&mut *tx)
    .await
    .map_err(internal)?;
    sqlx::query(
        "UPDATE friendships SET status = 'accepted', responded_at = UTC_TIMESTAMP()
         WHERE id = ? AND status = 'pending'",
    )
    .bind(id)
    .execute(&mut *tx)
    .await
    .map_err(internal)?;
    tx.commit().await.map_err(internal)?;

    let request = fetch_friend_request(&pool, id, false).await?;
    Ok(Json(friend_request_json(&request, "incoming")))
}

pub async fn decline_friend_request(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
) -> Result<Json<Value>, ApiError> {
    user.require_write()?;
    let id = path_id(id)?;
    let row = sqlx::query_as::<_, (u64, u64, String)>(
        "SELECT requester_id, addressee_id, status FROM friendships WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(&pool)
    .await
    .map_err(internal)?
    .ok_or_else(|| ApiError::NotFound(format!("no friend request with id {id}")))?;
    if row.1 != user.id {
        return Err(ApiError::Forbidden(
            "only the addressee may decline this request".into(),
        ));
    }
    if row.2 != "pending" {
        return Err(ApiError::NotFound(format!(
            "no open friend request with id {id}"
        )));
    }

    let updated = sqlx::query(
        "UPDATE friendships SET status = 'declined', responded_at = UTC_TIMESTAMP()
         WHERE id = ? AND addressee_id = ? AND status = 'pending'",
    )
    .bind(id)
    .bind(user.id)
    .execute(&pool)
    .await
    .map_err(internal)?;
    // Zwischen SELECT und UPDATE kann die Anfrage zurueckgezogen oder
    // angenommen worden sein.
    if updated.rows_affected() == 0 {
        return Err(ApiError::NotFound(format!(
            "no open friend request with id {id}"
        )));
    }
    let request = fetch_friend_request(&pool, id, false).await?;
    Ok(Json(friend_request_json(&request, "incoming")))
}

/// Zurueckziehen darf nur die Person, die die Anfrage gestellt hat.
pub async fn cancel_friend_request(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
) -> Result<Json<Value>, ApiError> {
    user.require_write()?;
    let id = path_id(id)?;
    let deleted = sqlx::query(
        "DELETE FROM friendships
         WHERE id = ? AND requester_id = ? AND status = 'pending'",
    )
    .bind(id)
    .bind(user.id)
    .execute(&pool)
    .await
    .map_err(internal)?;
    if deleted.rows_affected() == 0 {
        return Err(ApiError::NotFound(format!(
            "no pending friend request with id {id}"
        )));
    }
    Ok(Json(json!({ "deleted": deleted.rows_affected() })))
}

/// Entfernt eine bestehende Freundschaft. `{id}` ist die Kennung der anderen
/// Person, nicht die Zeile in `friendships`.
pub async fn remove_friend(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
) -> Result<Json<Value>, ApiError> {
    user.require_write()?;
    let id = path_id(id)?;
    if id == user.id {
        return bad("Das ist dein eigenes Konto.".into());
    }
    let deleted = sqlx::query(
        "DELETE FROM friendships
         WHERE status = 'accepted'
           AND ((requester_id = ? AND addressee_id = ?)
             OR (requester_id = ? AND addressee_id = ?))",
    )
    .bind(user.id)
    .bind(id)
    .bind(id)
    .bind(user.id)
    .execute(&pool)
    .await
    .map_err(internal)?;
    if deleted.rows_affected() == 0 {
        return Err(ApiError::NotFound(format!(
            "no friendship with user {id}"
        )));
    }
    Ok(Json(json!({ "deleted": deleted.rows_affected() })))
}

#[derive(Debug, Deserialize)]
pub struct LoginDto {
    #[serde(alias = "user", alias = "name")]
    username: Option<String>,
    #[serde(alias = "mail", alias = "email")]
    email: Option<String>,
    password: String,
}

#[derive(Debug, Deserialize)]
pub struct RegisterDto {
    username: String,
    #[serde(default)]
    email: Option<String>,
    password: String,
}

/// Nach `MAX_LOGIN_ATTEMPTS` Fehlversuchen innerhalb des Zeitfensters wird das
/// Konto fuer `LOGIN_LOCK_MINUTES` gesperrt. Das schuetzt gegen Durchprobieren
/// von Passwoertern, ohne dass ein richtiger Login nach der Wartezeit scheitert.
const MAX_LOGIN_ATTEMPTS: u32 = 5;
const LOGIN_ATTEMPT_WINDOW_MINUTES: i64 = 15;
const LOGIN_LOCK_MINUTES: i64 = 15;

pub async fn login(
    State(pool): State<MySqlPool>,
    payload: Result<Json<LoginDto>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let Json(dto) = payload.map_err(|e| ApiError::BadRequest(e.body_text()))?;

    let username = dto.username.clone().unwrap_or_default().trim().to_string();
    let email = dto.email.clone().unwrap_or_default().trim().to_string();
    if username.is_empty() && email.is_empty() {
        return bad("username or email is required".into());
    }
    if dto.password.is_empty() {
        return bad("password is required".into());
    }

    let now = Utc::now().naive_utc();
    let row = if !username.is_empty() {
        sqlx::query_as::<_, AuthUser>(
            "SELECT id, email, password_hash, is_locked, locked_until,
                    failed_attempts, last_failed_at
             FROM users WHERE username = ?",
        )
        .bind(&username)
        .fetch_optional(&pool)
        .await
        .map_err(|e| ApiError::Internal(e.into()))?
    } else {
        sqlx::query_as::<_, AuthUser>(
            "SELECT id, email, password_hash, is_locked, locked_until,
                    failed_attempts, last_failed_at
             FROM users WHERE email = ?",
        )
        .bind(&email)
        .fetch_optional(&pool)
        .await
        .map_err(|e| ApiError::Internal(e.into()))?
    };

    let user = row.ok_or_else(|| ApiError::Unauthorized("invalid credentials".into()))?;

    if user.is_locked {
        let still_locked = user.locked_until.map(|until| until > now).unwrap_or(true);
        if still_locked {
            return Err(ApiError::Forbidden("account is locked".into()));
        }
        // Abgelaufene Sperre entfernen; sonst bleibt das Konto nach Ablauf
        // dauerhaft gesperrt.
        sqlx::query(
            "UPDATE users
             SET is_locked = FALSE, locked_until = NULL, locked_reason = NULL,
                 failed_attempts = 0, last_failed_at = NULL
             WHERE id = ?",
        )
        .bind(user.id)
        .execute(&pool)
        .await
        .map_err(internal)?;
    }

    if !verify_password(&dto.password, &user.password_hash) {
        let recent = user
            .last_failed_at
            .map(|last| now - last < chrono::Duration::minutes(LOGIN_ATTEMPT_WINDOW_MINUTES))
            .unwrap_or(false);
        let attempts = if recent {
            user.failed_attempts.saturating_add(1)
        } else {
            1
        };
        let lock = attempts >= MAX_LOGIN_ATTEMPTS;
        let locked_until = lock.then(|| now + chrono::Duration::minutes(LOGIN_LOCK_MINUTES));
        let reason = lock.then(|| "Too many failed login attempts".to_string());

        sqlx::query(
            "UPDATE users
             SET failed_attempts = ?, last_failed_at = ?,
                 is_locked = ?, locked_until = ?, locked_reason = ?
             WHERE id = ?",
        )
        .bind(attempts)
        .bind(now)
        .bind(lock)
        .bind(locked_until)
        .bind(reason)
        .bind(user.id)
        .execute(&pool)
        .await
        .map_err(internal)?;

        if lock {
            return Err(ApiError::Forbidden(format!(
                "account is locked for {LOGIN_LOCK_MINUTES} minutes after too many failed login attempts"
            )));
        }
        return Err(ApiError::Unauthorized("invalid credentials".into()));
    }

    // Erfolgreiche Anmeldung: Zaehler und eine allenfalls abgelaufene Sperre
    // werden zurueckgesetzt.
    sqlx::query(
        "UPDATE users
         SET failed_attempts = 0, last_failed_at = NULL,
             is_locked = FALSE, locked_until = NULL, locked_reason = NULL
         WHERE id = ?",
    )
    .bind(user.id)
    .execute(&pool)
    .await
    .map_err(internal)?;

    let permissions = fetch_permissions(&pool, user.id).await?;
    let (token, expires_at) = issue_token(&pool, user.id).await?;
    Ok(Json(auth_json(
        &permissions,
        Some(&user.email),
        Some((&token, &expires_at)),
    )))
}

pub async fn register(
    State(pool): State<MySqlPool>,
    payload: Result<Json<RegisterDto>, JsonRejection>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let Json(dto) = payload.map_err(|e| ApiError::BadRequest(e.body_text()))?;

    let username = dto.username.trim();
    if username.is_empty() {
        return bad("username is required".into());
    }
    if dto.password.is_empty() {
        return bad("password is required".into());
    }
    let email = dto
        .email
        .clone()
        .unwrap_or_else(|| format!("{username}@example.invalid"))
        .trim()
        .to_string();
    if email.is_empty() {
        return bad("email is required".into());
    }

    let exists = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM users WHERE username = ? OR email = ?",
    )
    .bind(username)
    .bind(&email)
    .fetch_one(&pool)
    .await
    .map_err(|e| ApiError::Internal(e.into()))?;
    if exists > 0 {
        return Err(ApiError::Conflict("username or email already exists".into()));
    }

    // Selbstregistrierung legt immer Spieler:innen an. Rollen vergibt nur die
    // Administration; so kann sich niemand selbst zum Admin machen.
    let hash = hash_password(&dto.password);

    let insert = sqlx::query(
        "INSERT INTO users (username, email, password_hash, role) VALUES (?, ?, ?, 'player')",
    )
    .bind(username)
    .bind(&email)
    .bind(&hash)
    .execute(&pool)
    .await
    .map_err(|e| ApiError::Internal(e.into()))?;
    let id = insert.last_insert_id();

    // Jede Person startet mit einem Rating. Die Migration legt die Zeile nur
    // fuer die damals vorhandenen Konten an.
    sqlx::query("INSERT INTO player_ratings (user_id) VALUES (?)")
        .bind(id)
        .execute(&pool)
        .await
        .map_err(|e| ApiError::Internal(e.into()))?;

    let permissions = fetch_permissions(&pool, id).await?;
    let (token, expires_at) = issue_token(&pool, id).await?;

    Ok((
        StatusCode::CREATED,
        Json(auth_json(
            &permissions,
            Some(&email),
            Some((&token, &expires_at)),
        )),
    ))
}

pub async fn logout(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    if let Some(token) = bearer_token(&headers) {
        sqlx::query("DELETE FROM auth_tokens WHERE token_hash = ? AND user_id = ?")
            .bind(hash_token(token))
            .bind(user.id)
            .execute(&pool)
            .await
            .map_err(internal)?;
    }
    Ok(Json(json!({ "ok": true })))
}

/// Die angemeldete Person samt Rechten - fuer die Oberflaeche nach einem Reload.
pub async fn me(user: CurrentUser) -> Result<Json<Value>, ApiError> {
    Ok(Json(auth_json(&user, None, None)))
}

pub async fn list_game_types(
    State(pool): State<MySqlPool>,
    _user: CurrentUser,
) -> Result<Json<Value>, ApiError> {
    let games = sqlx::query_as::<_, GameType>(
        "SELECT id, name, display_name, max_players, rules_json FROM game_types ORDER BY id",
    )
    .fetch_all(&pool)
    .await
    .map_err(|e| ApiError::Internal(e.into()))?;
    Ok(Json(json!(games)))
}

/// Grenzen fuer neue Katalogspiele. `game_types.max_players` ist ein
/// TINYINT UNSIGNED, mehr als 16 Sitzplaetze sind fuer die Oberflaeche aber
/// nicht sinnvoll.
const MIN_GAME_PLAYERS: u16 = 2;
const MAX_GAME_PLAYERS: u16 = 16;

#[derive(Debug, Deserialize)]
pub struct CreateGameTypeDto {
    name: String,
    display_name: String,
    #[serde(default = "default_game_players")]
    max_players: u16,
    /// Spiellogik und Darstellung; `None` = Eintrag ohne Brett („in Arbeit“).
    #[serde(default)]
    rules_json: Option<Value>,
}

fn default_game_players() -> u16 {
    2
}

#[derive(Debug, Deserialize)]
pub struct UpdateGameTypeDto {
    display_name: Option<String>,
    max_players: Option<u16>,
    /// Fehlt das Feld, bleibt die Logik unveraendert. `null` entfernt sie.
    #[serde(default, deserialize_with = "deserialize_some")]
    rules_json: Option<Option<Value>>,
}

/// Unterscheidet ein fehlendes Feld (`None`) von einem ausdruecklichen `null`
/// (`Some(None)`). Ohne diesen Helfer macht Serde aus beidem `None`.
fn deserialize_some<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Vorlagen, die das Frontend als Brett umsetzen kann. Neue Spiele waehlen
/// eine davon; `grid` ist ein freies Raster, `connect-four` laesst Steine fallen.
const GAME_ENGINES: [&str; 5] = ["connect-four", "grid", "memory", "chess", "mensch"];
const GAME_ACCENTS: [&str; 6] = ["red", "amber", "violet", "teal", "blue", "rose"];
const MIN_BOARD_SIZE: u64 = 3;
const MAX_BOARD_SIZE: u64 = 20;
const MAX_RULES_JSON_BYTES: usize = 16 * 1024;

/// Prueft die von der Administration bearbeitete Spiellogik. Die Struktur ist
/// bewusst klein: das Frontend liest dieselben Felder, unbekannte Schluessel
/// werden abgelehnt, damit sich kein beliebiger Code in der Datenbank sammelt.
/// `game_name` liefert die Standard-Engine, wenn `rules_json` keine nennt.
fn validate_rules_json(game_name: &str, value: &Value) -> Result<(), ApiError> {
    let encoded = serde_json::to_string(value).map_err(|e| ApiError::BadRequest(e.to_string()))?;
    if encoded.len() > MAX_RULES_JSON_BYTES {
        return bad(format!(
            "rules_json must not exceed {MAX_RULES_JSON_BYTES} bytes"
        ));
    }
    let Some(object) = value.as_object() else {
        return bad("rules_json must be an object or null".into());
    };

    for key in object.keys() {
        if !matches!(
            key.as_str(),
            "engine" | "tagline" | "description" | "rules" | "accent" | "board" | "win_length"
                | "gravity"
        ) {
            return bad(format!("rules_json has an unknown field '{key}'"));
        }
    }

    if let Some(engine) = object.get("engine") {
        let Some(engine) = engine.as_str() else {
            return bad("rules_json.engine must be a string".into());
        };
        if !GAME_ENGINES.contains(&engine) {
            return bad(format!(
                "rules_json.engine '{engine}' is not one of {}",
                GAME_ENGINES.join(", ")
            ));
        }
    }

    let effective_engine = game_engine(game_name, Some(value));
    let mut largest_side = {
        // Ohne eigenes Brett gelten die Maße der Engine-Vorlage; so kann eine
        // Gewinnlänge nicht größer sein als das tatsächliche Standardbrett.
        let grid = grid_rules(&effective_engine, Some(value));
        grid.rows.max(grid.cols) as u64
    };
    if let Some(board) = object.get("board") {
        if !board.is_null() {
            let Some(board) = board.as_object() else {
                return bad("rules_json.board must be an object or null".into());
            };
            for key in board.keys() {
                if !matches!(key.as_str(), "rows" | "cols") {
                    return bad(format!("rules_json.board has an unknown field '{key}'"));
                }
            }
            let rows = board
                .get("rows")
                .and_then(Value::as_u64)
                .ok_or_else(|| ApiError::BadRequest("rules_json.board.rows is missing".into()))?;
            let cols = board
                .get("cols")
                .and_then(Value::as_u64)
                .ok_or_else(|| ApiError::BadRequest("rules_json.board.cols is missing".into()))?;
            for (label, size) in [("rows", rows), ("cols", cols)] {
                if !(MIN_BOARD_SIZE..=MAX_BOARD_SIZE).contains(&size) {
                    return bad(format!(
                        "rules_json.board.{label} must be between {MIN_BOARD_SIZE} and {MAX_BOARD_SIZE}"
                    ));
                }
            }
            largest_side = rows.max(cols);
        }
    }

    if let Some(win_length) = object.get("win_length") {
        let Some(win_length) = win_length.as_u64() else {
            return bad("rules_json.win_length must be a number".into());
        };
        if !(MIN_BOARD_SIZE..=MAX_BOARD_SIZE).contains(&win_length) {
            return bad(format!(
                "rules_json.win_length must be between {MIN_BOARD_SIZE} and {MAX_BOARD_SIZE}"
            ));
        }
        if win_length > largest_side {
            return bad("rules_json.win_length must fit on the board".into());
        }
    }

    if let Some(gravity) = object.get("gravity") {
        if !gravity.is_boolean() {
            return bad("rules_json.gravity must be true or false".into());
        }
    }

    for (key, max) in [("tagline", 160usize), ("description", 600usize)] {
        if let Some(text) = object.get(key) {
            let Some(text) = text.as_str() else {
                return bad(format!("rules_json.{key} must be a string"));
            };
            if text.chars().count() > max {
                return bad(format!("rules_json.{key} must not exceed {max} characters"));
            }
        }
    }

    if let Some(rules) = object.get("rules") {
        let Some(rules) = rules.as_array() else {
            return bad("rules_json.rules must be an array".into());
        };
        if rules.len() > 20 {
            return bad("rules_json.rules must not contain more than 20 entries".into());
        }
        for rule in rules {
            let Some(rule) = rule.as_str() else {
                return bad("rules_json.rules must only contain strings".into());
            };
            if rule.chars().count() > 240 {
                return bad("a rule must not exceed 240 characters".into());
            }
        }
    }

    if let Some(accent) = object.get("accent") {
        let Some(accent) = accent.as_str() else {
            return bad("rules_json.accent must be a string".into());
        };
        if !GAME_ACCENTS.contains(&accent) {
            return bad(format!(
                "rules_json.accent '{accent}' is not one of {}",
                GAME_ACCENTS.join(", ")
            ));
        }
    }

    Ok(())
}

/// Technische Kennung eines Spiels: sie steht im Pfad (`/games/:name`) und in
/// `game_types.name`, deshalb nur Kleinbuchstaben, Ziffern und einzelne
/// Bindestriche. Grossschreibung wird stillschweigend vereinheitlicht.
fn normalise_game_name(raw: &str) -> Result<String, ApiError> {
    let name = raw.trim().to_ascii_lowercase();
    if name.is_empty() {
        return bad("game name is required".into());
    }
    if name.chars().count() > 64 {
        return bad("game name must not exceed 64 characters".into());
    }
    let allowed = name
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if !allowed || name.starts_with('-') || name.ends_with('-') || name.contains("--") {
        return bad(
            "game name may only contain lowercase letters, digits and single hyphens".into(),
        );
    }
    Ok(name)
}

async fn fetch_game_type(pool: &MySqlPool, id: u64) -> Result<GameType, ApiError> {
    sqlx::query_as::<_, GameType>(
        "SELECT id, name, display_name, max_players, rules_json FROM game_types WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
    .map_err(internal)?
    .ok_or_else(|| ApiError::NotFound(format!("no game type with id {id}")))
}

/// Legt ein Spiel im Katalog an (nur Admin). Regeln und Vorschau bleiben im
/// Frontend; hier entsteht der technische Eintrag, unter dem Ergebnisse
/// gespeichert werden.
pub async fn create_game_type(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    payload: Result<Json<CreateGameTypeDto>, JsonRejection>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    user.require_admin()?;
    let Json(dto) = payload.map_err(|e| ApiError::BadRequest(e.body_text()))?;

    let name = normalise_game_name(&dto.name)?;
    let display_name = dto.display_name.trim();
    if display_name.is_empty() {
        return bad("display name is required".into());
    }
    if display_name.chars().count() > 128 {
        return bad("display name must not exceed 128 characters".into());
    }
    if !(MIN_GAME_PLAYERS..=MAX_GAME_PLAYERS).contains(&dto.max_players) {
        return bad(format!(
            "max_players must be between {MIN_GAME_PLAYERS} and {MAX_GAME_PLAYERS}"
        ));
    }
    if let Some(rules) = &dto.rules_json {
        validate_rules_json(&name, rules)?;
    }

    let exists = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM game_types WHERE name = ?")
        .bind(&name)
        .fetch_one(&pool)
        .await
        .map_err(internal)?;
    if exists > 0 {
        return Err(ApiError::Conflict(format!(
            "game type '{name}' already exists"
        )));
    }

    let insert = sqlx::query(
        "INSERT INTO game_types (name, display_name, max_players, rules_json) VALUES (?, ?, ?, ?)",
    )
    .bind(&name)
    .bind(display_name)
    .bind(dto.max_players)
    .bind(dto.rules_json)
    .execute(&pool)
    .await
    .map_err(internal)?;

    let game = fetch_game_type(&pool, insert.last_insert_id()).await?;
    Ok((StatusCode::CREATED, Json(json!(game))))
}

/// Aendert Anzeige, Spielerzahl oder Spiellogik eines Katalogeintrags (nur
/// Admin). Die technische Kennung bleibt unveraendert, weil Sitzungen und
/// Verlaeufe darauf verweisen.
pub async fn update_game_type(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
    payload: Result<Json<UpdateGameTypeDto>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let id = path_id(id)?;
    let game = fetch_game_type(&pool, id).await?;
    let Json(dto) = payload.map_err(|e| ApiError::BadRequest(e.body_text()))?;

    let display_name = match dto.display_name {
        Some(display_name) => {
            let display_name = display_name.trim().to_string();
            if display_name.is_empty() {
                return bad("display name is required".into());
            }
            if display_name.chars().count() > 128 {
                return bad("display name must not exceed 128 characters".into());
            }
            display_name
        }
        None => game.display_name,
    };

    let max_players = match dto.max_players {
        Some(max_players) => {
            if !(MIN_GAME_PLAYERS..=MAX_GAME_PLAYERS).contains(&max_players) {
                return bad(format!(
                    "max_players must be between {MIN_GAME_PLAYERS} and {MAX_GAME_PLAYERS}"
                ));
            }
            max_players
        }
        None => game.max_players as u16,
    };

    let rules_json = match dto.rules_json {
        Some(Some(rules)) => {
            validate_rules_json(&game.name, &rules)?;
            Some(rules)
        }
        Some(None) => None,
        None => game.rules_json,
    };

    sqlx::query(
        "UPDATE game_types SET display_name = ?, max_players = ?, rules_json = ? WHERE id = ?",
    )
    .bind(display_name)
    .bind(max_players)
    .bind(rules_json)
    .bind(id)
    .execute(&pool)
    .await
    .map_err(internal)?;

    Ok(Json(json!(fetch_game_type(&pool, id).await?)))
}

/// Entfernt ein Spiel aus dem Katalog (nur Admin).
///
/// Sitzungen und Verlaeufe bleiben bewusst erhalten: `game_sessions` verweist
/// ohne `ON DELETE` auf `game_types`. Solange eine Partie zu dem Spiel
/// existiert, antwortet die Route mit 409 statt die Historie zu loeschen.
pub async fn delete_game_type(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let id = path_id(id)?;
    let game = fetch_game_type(&pool, id).await?;

    let sessions = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM game_sessions WHERE game_type_id = ?",
    )
    .bind(id)
    .fetch_one(&pool)
    .await
    .map_err(internal)?;
    if sessions > 0 {
        return Err(ApiError::Conflict(format!(
            "game type '{}' still has {sessions} session(s); delete those sessions first",
            game.name
        )));
    }

    let deleted = sqlx::query("DELETE FROM game_types WHERE id = ?")
        .bind(id)
        .execute(&pool)
        .await
        .map_err(internal)?;
    Ok(Json(json!({ "deleted": deleted.rows_affected() })))
}

/* ------------------------------------------------------------------- Ratings */

/// Query-Parameter fuer die Rating-Routen. `game` ist der technische Spielname;
/// ohne Angabe wird das Gesamtrating (`game_type = ''`) geliefert.
#[derive(Debug, Deserialize)]
pub struct RatingQuery {
    game: Option<String>,
}

impl RatingQuery {
    /// Technischer Spielname oder `''` fuer das Gesamtrating.
    fn game_type(&self) -> &str {
        match self.game.as_deref() {
            Some(name) if !name.trim().is_empty() => name,
            _ => "",
        }
    }
}

/// Alle Ratings, absteigend. Hosts und Admins sehen die Rangliste, Spieler:innen
/// ausschliesslich ihr eigenes Rating. `?game=<name>` liefert die Rangliste
/// eines einzelnen Spiels, ohne Parameter die Gesamtwertung.
pub async fn list_ratings(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    Query(query): Query<RatingQuery>,
) -> Result<Json<Value>, ApiError> {
    let own_only = user.role == "player";
    let game_type = query.game_type();
    let sql = if own_only {
        "SELECT u.id AS user_id, COALESCE(r.game_type, ?) AS game_type, u.username, u.role,
                COALESCE(r.rating, ?) AS rating,
                COALESCE(r.games_played, 0) AS games_played,
                COALESCE(r.wins, 0) AS wins,
                COALESCE(r.losses, 0) AS losses,
                COALESCE(r.draws, 0) AS draws,
                CAST(DATE_FORMAT(COALESCE(r.updated_at, u.created_at),
                                 '%Y-%m-%dT%H:%i:%sZ') AS CHAR) AS updated_at
         FROM users u
         LEFT JOIN player_ratings r
                ON r.user_id = u.id AND r.game_type = ?
         WHERE u.id = ?
         ORDER BY rating DESC, games_played DESC, u.username"
    } else {
        "SELECT u.id AS user_id, COALESCE(r.game_type, ?) AS game_type, u.username, u.role,
                COALESCE(r.rating, ?) AS rating,
                COALESCE(r.games_played, 0) AS games_played,
                COALESCE(r.wins, 0) AS wins,
                COALESCE(r.losses, 0) AS losses,
                COALESCE(r.draws, 0) AS draws,
                CAST(DATE_FORMAT(COALESCE(r.updated_at, u.created_at),
                                 '%Y-%m-%dT%H:%i:%sZ') AS CHAR) AS updated_at
         FROM users u
         LEFT JOIN player_ratings r
                ON r.user_id = u.id AND r.game_type = ?
         ORDER BY rating DESC, games_played DESC, u.username"
    };
    let mut query = sqlx::query_as::<_, PlayerRating>(sql)
        .bind(game_type)
        .bind(DEFAULT_RATING)
        .bind(game_type);
    if own_only {
        query = query.bind(user.id);
    }
    let ratings = query.fetch_all(&pool).await.map_err(internal)?;
    Ok(Json(json!(ratings)))
}

/// Rating einer einzelnen Person. Spieler:innen duerfen nur ihr eigenes lesen.
/// Unbekannte Konten sind 404, vorhandene Konten ohne Zeile starten mit dem
/// Standardwert.
pub async fn read_rating(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
    Query(query): Query<RatingQuery>,
) -> Result<Json<Value>, ApiError> {
    let id = path_id(id)?;
    if user.role == "player" && id != user.id {
        return Err(ApiError::Forbidden(
            "players may only read their own rating".into(),
        ));
    }
    let rating = fetch_rating(&pool, id, query.game_type()).await?;
    Ok(Json(json!(rating)))
}

/// Elo-Aenderungen der gespeicherten Partien.
///
/// Hosts und Admins sehen alle. Spieler:innen bekommen die Aenderungen genau
/// der Sitzungen, an denen sie selbst einen Platz hatten – also auch die der
/// Gegenseite mit altem und neuem Wert, aber keine fremden Partien. Wer nur
/// zuschaut, sieht dementsprechend keine Elo-Aenderung.
pub async fn list_rating_changes(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
) -> Result<Json<Value>, ApiError> {
    const ALL: &str = "
        SELECT session_id, user_id, game_type, old_rating, new_rating, delta
        FROM rating_changes
        ORDER BY session_id DESC, game_type, user_id";
    const OWN_SESSIONS: &str = "
        SELECT rc.session_id, rc.user_id, rc.game_type, rc.old_rating, rc.new_rating, rc.delta
        FROM rating_changes rc
        JOIN game_session_players p
          ON p.session_id = rc.session_id AND p.user_id = ?
        ORDER BY rc.session_id DESC, rc.game_type, rc.user_id";

    let rows = if user.can_create_sessions {
        sqlx::query_as::<_, RatingChange>(ALL)
            .fetch_all(&pool)
            .await
            .map_err(internal)?
    } else {
        sqlx::query_as::<_, RatingChange>(OWN_SESSIONS)
            .bind(user.id)
            .fetch_all(&pool)
            .await
            .map_err(internal)?
    };
    Ok(Json(json!(rows)))
}

async fn fetch_rating(
    pool: &MySqlPool,
    id: u64,
    game_type: &str,
) -> Result<PlayerRating, ApiError> {
    sqlx::query_as::<_, PlayerRating>(
        "SELECT u.id AS user_id, COALESCE(r.game_type, ?) AS game_type, u.username, u.role,
                COALESCE(r.rating, ?) AS rating,
                COALESCE(r.games_played, 0) AS games_played,
                COALESCE(r.wins, 0) AS wins,
                COALESCE(r.losses, 0) AS losses,
                COALESCE(r.draws, 0) AS draws,
                CAST(DATE_FORMAT(COALESCE(r.updated_at, u.created_at),
                                 '%Y-%m-%dT%H:%i:%sZ') AS CHAR) AS updated_at
         FROM users u
         LEFT JOIN player_ratings r
                ON r.user_id = u.id AND r.game_type = ?
         WHERE u.id = ?",
    )
    .bind(game_type)
    .bind(DEFAULT_RATING)
    .bind(game_type)
    .bind(id)
    .fetch_optional(pool)
    .await
    .map_err(internal)?
    .ok_or_else(|| ApiError::NotFound(format!("no user with id {id}")))
}

#[derive(Debug, Deserialize)]
pub struct ResetRatingDto {
    /// Zielwert; ohne Angabe gilt der Standardwert 1000.
    rating: Option<i32>,
    /// Optionaler Grund fuer das Protokoll.
    reason: Option<String>,
    /// Standard ist true: ein Reset setzt auch Siege/Niederlagen zurueck.
    reset_stats: Option<bool>,
    /// Technischer Spielname; ohne Angabe wird das Gesamtrating zurueckgesetzt.
    game_type: Option<String>,
}

/// Setzt ein Rating zurueck (nur Admin). Der alte Wert bleibt im Protokoll.
pub async fn reset_rating(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
    payload: Result<Json<ResetRatingDto>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let id = path_id(id)?;
    let Json(dto) = payload.map_err(|e| ApiError::BadRequest(e.body_text()))?;

    let game_type = match dto.game_type.as_deref() {
        Some(name) if !name.trim().is_empty() => name,
        _ => "",
    };

    let target = fetch_rating(&pool, id, game_type).await?;
    let new_rating = dto.rating.unwrap_or(DEFAULT_RATING);
    if !(MIN_RATING..=MAX_RATING).contains(&new_rating) {
        return bad(format!(
            "rating must be between {MIN_RATING} and {MAX_RATING}"
        ));
    }
    let reset_stats = dto.reset_stats.unwrap_or(true);
    let reason = dto.reason.as_deref().map(str::trim).filter(|r| !r.is_empty());
    if reason.is_some_and(|r| r.chars().count() > 255) {
        return bad("reason must not exceed 255 characters".into());
    }

    let mut tx = pool.begin().await.map_err(internal)?;
    if reset_stats {
        sqlx::query(
            "INSERT INTO player_ratings
                 (user_id, game_type, rating, games_played, wins, losses, draws)
             VALUES (?, ?, ?, 0, 0, 0, 0)
             ON DUPLICATE KEY UPDATE
                 rating = VALUES(rating),
                 games_played = 0,
                 wins = 0,
                 losses = 0,
                 draws = 0",
        )
        .bind(id)
        .bind(game_type)
        .bind(new_rating)
        .execute(&mut *tx)
        .await
        .map_err(internal)?;
    } else {
        sqlx::query(
            "INSERT INTO player_ratings (user_id, game_type, rating)
             VALUES (?, ?, ?)
             ON DUPLICATE KEY UPDATE rating = VALUES(rating)",
        )
        .bind(id)
        .bind(game_type)
        .bind(new_rating)
        .execute(&mut *tx)
        .await
        .map_err(internal)?;
    }

    sqlx::query(
        "INSERT INTO rating_resets (user_id, game_type, admin_id, old_rating, new_rating, reason)
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(id)
    .bind(game_type)
    .bind(user.id)
    .bind(target.rating)
    .bind(new_rating)
    .bind(reason)
    .execute(&mut *tx)
    .await
    .map_err(internal)?;
    tx.commit().await.map_err(internal)?;

    Ok(Json(json!(fetch_rating(&pool, id, game_type).await?)))
}

/// Erwartungswert fuer `rating` gegen `opponent` (0..1).
fn expected_score(rating: i32, opponent: i32) -> f64 {
    1.0 / (1.0 + 10f64.powf((opponent - rating) as f64 / 400.0))
}

/// Elo-Aenderung fuer ein Ergebnis (`1` Sieg, `0.5` Remis, `0` Niederlage).
fn elo_delta(rating: i32, opponent: i32, score: f64) -> i32 {
    (RATING_K * (score - expected_score(rating, opponent))).round() as i32
}

fn clamp_rating(value: i32) -> i32 {
    value.clamp(MIN_RATING, MAX_RATING)
}

/// Beide neuen Ratings nach einem Ergebnis. Die Summe bleibt erhalten, weil
/// die Aenderung des einen die Gegenprobe des anderen ist.
fn rated_result(rating_a: i32, rating_b: i32, score_a: f64) -> (i32, i32) {
    let delta = elo_delta(rating_a, rating_b, score_a);
    (clamp_rating(rating_a + delta), clamp_rating(rating_b - delta))
}

/// Legt bei Bedarf die Rating-Zeile an und sperrt sie fuer die Transaktion.
async fn lock_rating(
    tx: &mut Transaction<'_, MySql>,
    user_id: u64,
    game_type: &str,
) -> Result<i32, ApiError> {
    sqlx::query(
        "INSERT INTO player_ratings (user_id, game_type)
         VALUES (?, ?)
         ON DUPLICATE KEY UPDATE user_id = user_id",
    )
    .bind(user_id)
    .bind(game_type)
    .execute(&mut **tx)
    .await
    .map_err(internal)?;
    sqlx::query_scalar::<_, i32>(
        "SELECT rating FROM player_ratings WHERE user_id = ? AND game_type = ? FOR UPDATE",
    )
    .bind(user_id)
    .bind(game_type)
    .fetch_one(&mut **tx)
    .await
    .map_err(internal)
}

async fn store_rating(
    tx: &mut Transaction<'_, MySql>,
    user_id: u64,
    game_type: &str,
    rating: i32,
    won: bool,
    lost: bool,
    drawn: bool,
) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE player_ratings
         SET rating = ?,
             games_played = games_played + 1,
             wins = wins + ?,
             losses = losses + ?,
             draws = draws + ?
         WHERE user_id = ? AND game_type = ?",
    )
    .bind(rating)
    .bind(won as u8)
    .bind(lost as u8)
    .bind(drawn as u8)
    .bind(user_id)
    .bind(game_type)
    .execute(&mut **tx)
    .await
    .map_err(internal)?;
    Ok(())
}

/// Haelts den Stand vor und nach dieser Partie fest. Das Frontend zeigt daraus
/// "1000 -> 1016 (+16)", auch wenn sich das Rating inzwischen weitergeaendert
/// hat. Laeuft ein Schreiben versehentlich zweimal, bleibt die letzte Aenderung
/// mit dem dann gueltigen Rating konsistent.
async fn store_rating_change(
    tx: &mut Transaction<'_, MySql>,
    session_id: u64,
    user_id: u64,
    game_type: &str,
    old_rating: i32,
    new_rating: i32,
) -> Result<(), ApiError> {
    sqlx::query(
        "INSERT INTO rating_changes
             (session_id, user_id, game_type, old_rating, new_rating, delta)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
             old_rating = VALUES(old_rating),
             new_rating = VALUES(new_rating),
             delta = VALUES(delta)",
    )
    .bind(session_id)
    .bind(user_id)
    .bind(game_type)
    .bind(old_rating)
    .bind(new_rating)
    .bind(new_rating - old_rating)
    .execute(&mut **tx)
    .await
    .map_err(internal)?;
    Ok(())
}

/// Verbucht ein Ergebnis fuer zwei bekannte Konten in einer bestimmten
/// Wertung (`game_type`). `score_a` ist 1 fuer einen Sieg von A, 0.5 fuer Remis
/// und 0 fuer eine Niederlage. `session_id` verknuepft die Aenderung mit der
/// Partie, damit sie spaeter angezeigt werden kann.
#[allow(clippy::too_many_arguments)]
async fn record_rating_result(
    tx: &mut Transaction<'_, MySql>,
    session_id: u64,
    user_a: u64,
    user_b: u64,
    game_type: &str,
    score_a: f64,
) -> Result<(), ApiError> {
    if user_a == user_b {
        return Ok(());
    }
    let rating_a = lock_rating(tx, user_a, game_type).await?;
    let rating_b = lock_rating(tx, user_b, game_type).await?;
    let (new_a, new_b) = rated_result(rating_a, rating_b, score_a);

    let drawn = (score_a - 0.5).abs() < f64::EPSILON;
    store_rating(
        tx,
        user_a,
        game_type,
        new_a,
        score_a > 0.5,
        score_a < 0.5,
        drawn,
    )
    .await?;
    store_rating(
        tx,
        user_b,
        game_type,
        new_b,
        score_a < 0.5,
        score_a > 0.5,
        drawn,
    )
    .await?;
    store_rating_change(tx, session_id, user_a, game_type, rating_a, new_a).await?;
    store_rating_change(tx, session_id, user_b, game_type, rating_b, new_b).await?;
    Ok(())
}

/// Wertet eine beendete Sitzung aus, sofern beide Plaetze einem Konto gehoeren.
///
/// Jede Partie zaehlt fuer die spielspezifische Wertung (`game_type`) UND fuer
/// das Gesamtrating (`''`). Beide werden mit demselben Ergebnis und dem
/// jeweiligen Gegner-Rating fortgeschrieben.
async fn record_rating_for_players(
    tx: &mut Transaction<'_, MySql>,
    session_id: u64,
    players: &[SessionPlayer],
    game_type: &str,
    outcome: &str,
    winner_side: Option<&str>,
) -> Result<(), ApiError> {
    if outcome != "win" && outcome != "draw" {
        return Ok(());
    }
    let red = player_id_of(players, "red");
    let yellow = player_id_of(players, "yellow");
    let (Some(red), Some(yellow)) = (red, yellow) else {
        return Ok(());
    };
    let score_red = if outcome == "draw" {
        0.5
    } else if winner_side == Some("red") {
        1.0
    } else {
        0.0
    };
    // Zuerst die spielspezifische Wertung, dann die Sammelzeile.
    record_rating_result(tx, session_id, red, yellow, game_type, score_red).await?;
    if game_type != "" {
        record_rating_result(tx, session_id, red, yellow, "", score_red).await?;
    }
    Ok(())
}

/* ------------------------------------------------------------------ Sitzungen */

/// Gehostete Sitzungen, neueste zuerst.
///
/// Ad-hoc-Partien (`/play` ohne Sitzung) stehen hier nicht: sie haben weder
/// Host noch Teilnehmer und wuerden im Dashboard als leere Karten erscheinen.
pub async fn list_sessions(
    State(pool): State<MySqlPool>,
    _user: CurrentUser,
) -> Result<Json<Value>, ApiError> {
    let sql = format!(
        "{SESSION_COLUMNS}
         WHERE JSON_EXTRACT(s.metadata_json, '$.ad_hoc') IS NOT TRUE
         ORDER BY s.started_at DESC"
    );
    let sessions = sqlx::query_as::<_, Session>(&sql)
        .fetch_all(&pool)
        .await
        .map_err(|e| ApiError::Internal(e.into()))?;

    let ids: Vec<u64> = sessions.iter().map(|s| s.id).collect();
    let players = fetch_players(&pool, &ids).await?;

    Ok(Json(json!(sessions
        .iter()
        .map(|session| session_json(session, players_of(&players, session.id)))
        .collect::<Vec<Value>>())))
}

pub async fn read_session(
    State(pool): State<MySqlPool>,
    _user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
) -> Result<Json<Value>, ApiError> {
    let id = session_id(id)?;
    Ok(Json(session_json_by_id(&pool, id).await?))
}

#[derive(Debug, Deserialize)]
pub struct CreateSessionDto {
    game_type: String,
    host_id: u64,
    players: SeatPair,
    /// `true` = Freundschaftsspiel; Ergebnis und Verlauf bleiben erhalten,
    /// aber `player_ratings` wird nicht fortgeschrieben.
    #[serde(default)]
    friendly: bool,
}

/// `red` und `yellow` sind Sitzplaetze, keine Farben (siehe `types.ts`).
#[derive(Debug, Deserialize)]
pub struct SeatPair {
    red: u64,
    yellow: u64,
}

#[derive(Debug, Deserialize)]
pub struct SurrenderDto {
    user_id: u64,
}

pub async fn create_session(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    payload: Result<Json<CreateSessionDto>, JsonRejection>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let Json(dto) = payload.map_err(|e| ApiError::BadRequest(e.body_text()))?;

    user.require_create_sessions()?;
    if !user.is_admin() && dto.host_id != user.id {
        return Err(ApiError::Forbidden(
            "hosts may only create their own sessions".into(),
        ));
    }
    if dto.players.red == dto.players.yellow {
        return bad("Rot und Gelb brauchen zwei verschiedene Spieler:innen.".into());
    }

    let game_type_id = sqlx::query_scalar::<_, u32>("SELECT id FROM game_types WHERE name = ?")
        .bind(&dto.game_type)
        .fetch_optional(&pool)
        .await
        .map_err(|e| ApiError::Internal(e.into()))?
        .ok_or_else(|| ApiError::BadRequest(format!("unknown game type '{}'", dto.game_type)))?;

    for (role, id) in [
        ("host", dto.host_id),
        ("player", dto.players.red),
        ("player", dto.players.yellow),
    ] {
        let access = sqlx::query_as::<_, (String, bool)>(
            "SELECT role, can_write FROM v_user_permissions WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(&pool)
        .await
        .map_err(|e| ApiError::Internal(e.into()))?;
        let Some((actual_role, can_write)) = access else {
            return bad(format!("unknown {role} with id {id}"));
        };
        if !can_write {
            return bad(format!("{role} with id {id} is locked"));
        }
        if role == "host" && actual_role != "host" && actual_role != "admin" {
            return bad(format!("host with id {id} must have the host or admin role"));
        }
    }

    // Die Oberflaeche blockt das ebenso. Hier wird es noch einmal geprueft, weil
    // das Backend sonst mehrere offene Sitzungen zulasse.
    let open = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM game_sessions WHERE outcome IS NULL",
    )
    .fetch_one(&pool)
    .await
    .map_err(|e| ApiError::Internal(e.into()))?;
    if open > 0 {
        return bad("Es laeuft bereits eine Partie.".into());
    }

    let mut tx = pool.begin().await.map_err(|e| ApiError::Internal(e.into()))?;
    let metadata = if dto.friendly {
        Some(json!({ "friendly": true }))
    } else {
        None
    };
    let session_id = insert_session(&mut tx, game_type_id, Some(dto.host_id), metadata).await?;

    // Sitzplatz 0 beginnt, Sitzplatz 1 antwortet (siehe `SIDES`).
    for (seat, (side, user_id)) in SIDES
        .iter()
        .zip([(dto.players.red), (dto.players.yellow)])
        .enumerate()
    {
        sqlx::query(
            "INSERT INTO game_session_players (session_id, seat_index, user_id, side)
             VALUES (?, ?, ?, ?)",
        )
        .bind(session_id)
        .bind(seat as u8)
        .bind(user_id)
        .bind(*side)
        .execute(&mut *tx)
        .await
        .map_err(|e| ApiError::Internal(e.into()))?;
    }
    tx.commit().await.map_err(|e| ApiError::Internal(e.into()))?;

    Ok((StatusCode::CREATED, Json(session_json_by_id(&pool, session_id).await?)))
}

/// Legt eine Zeile in `game_sessions` an und gibt die neue id zurueck.
///
/// `finished_at` bleibt NULL, das verlangt `chk_session_outcome`.
async fn insert_session(
    tx: &mut Transaction<'_, MySql>,
    game_type_id: u32,
    host_id: Option<u64>,
    metadata: Option<Value>,
) -> Result<u64, ApiError> {
    let insert = sqlx::query(
        "INSERT INTO game_sessions (game_type_id, host_id, session_source, metadata_json)
         VALUES (?, ?, 'digital', ?)",
    )
    .bind(game_type_id)
    .bind(host_id)
    .bind(metadata)
    .execute(&mut **tx)
    .await
    .map_err(|e| ApiError::Internal(e.into()))?;
    Ok(insert.last_insert_id())
}

pub async fn pause_session(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
) -> Result<Json<Value>, ApiError> {
    let id = session_id(id)?;
    let session = require_open_session(&pool, id).await?;
    user.require_session_manager(&session)?;
    if session.paused_at.is_some() {
        return bad("Diese Sitzung ist bereits pausiert.".into());
    }

    // Eine Pause aendert weder `outcome` noch `finished_at`; `chk_session_outcome`
    // erlaubt beides nur zusammen.
    sqlx::query(
        "UPDATE game_sessions
         SET metadata_json = JSON_SET(COALESCE(metadata_json, JSON_OBJECT()), '$.paused_at', ?)
         WHERE id = ? AND outcome IS NULL",
    )
    .bind(now_iso())
    .bind(id)
    .execute(&pool)
    .await
    .map_err(|e| ApiError::Internal(e.into()))?;

    Ok(Json(session_json_by_id(&pool, id).await?))
}

pub async fn resume_session(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
) -> Result<Json<Value>, ApiError> {
    let id = session_id(id)?;
    let session = require_open_session(&pool, id).await?;
    user.require_session_manager(&session)?;
    let Some(paused_at) = session.paused_at.clone() else {
        return bad("Diese Sitzung laeuft bereits.".into());
    };

    // Die abgeschlossene Pause wird festgeschrieben, damit die Spielzeit auch
    // nach einem Neuladen des Fensters stimmt.
    let spent = elapsed_ms_since(&paused_at);
    let total = session.paused_ms + spent;

    sqlx::query(
        "UPDATE game_sessions
         SET metadata_json = JSON_SET(
                 JSON_REMOVE(COALESCE(metadata_json, JSON_OBJECT()), '$.paused_at'),
                 '$.paused_ms', ?)
         WHERE id = ? AND outcome IS NULL",
    )
    .bind(total)
    .bind(id)
    .execute(&pool)
    .await
    .map_err(|e| ApiError::Internal(e.into()))?;

    Ok(Json(session_json_by_id(&pool, id).await?))
}

/// Millisekunden seit einem Zeitstempel aus `metadata_json.paused_at`.
fn elapsed_ms_since(iso: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(iso)
        .map(|then| {
            (Utc::now() - then.with_timezone(&Utc))
                .num_milliseconds()
                .max(0)
        })
        .unwrap_or(0)
}

pub async fn abort_session(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
) -> Result<Json<Value>, ApiError> {
    let id = session_id(id)?;
    let session = require_open_session(&pool, id).await?;
    user.require_session_manager(&session)?;

    sqlx::query(
        "UPDATE game_sessions
         SET outcome = 'aborted',
             finished_at = UTC_TIMESTAMP(),
             metadata_json = JSON_SET(
                 JSON_REMOVE(COALESCE(metadata_json, JSON_OBJECT()), '$.paused_at'),
                 '$.abort_reason', 'host')
         WHERE id = ? AND outcome IS NULL",
    )
    .bind(id)
    .execute(&pool)
    .await
    .map_err(|e| ApiError::Internal(e.into()))?;

    Ok(Json(session_json_by_id(&pool, id).await?))
}

pub async fn surrender_session(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
    payload: Result<Json<SurrenderDto>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let id = session_id(id)?;
    let Json(dto) = payload.map_err(|e| ApiError::BadRequest(e.body_text()))?;
    user.require_play()?;
    let session = require_open_session(&pool, id).await?;

    // Aufgeben darf nur die Person selbst; Admins duerfen eine Aufgabe erzwingen.
    if !user.is_admin() && dto.user_id != user.id {
        return Err(ApiError::Forbidden(
            "players may only surrender their own seat".into(),
        ));
    }

    let mut tx = pool.begin().await.map_err(internal)?;
    let players = fetch_players_in(&mut tx, id).await?;

    // Der Aufgebende sitzt auf dem Platz, der verliert.
    let loser = players
        .iter()
        .find(|player| player.user_id == Some(dto.user_id))
        .and_then(|player| player.side.clone())
        .ok_or_else(|| {
            ApiError::BadRequest("Diese Person sitzt in dieser Sitzung nicht am Brett.".into())
        })?;

    let winner = other_side(&loser)
        .ok_or_else(|| ApiError::Internal(anyhow::anyhow!("unknown side '{loser}'")))?;

    let finished = sqlx::query(
        "UPDATE game_sessions
         SET outcome = 'win',
             finished_at = UTC_TIMESTAMP(),
             metadata_json = JSON_SET(
                 JSON_REMOVE(COALESCE(metadata_json, JSON_OBJECT()), '$.paused_at'),
                 '$.winner_side', ?,
                 '$.abort_reason', 'surrender',
                 '$.surrendered_by', ?)
         WHERE id = ? AND outcome IS NULL",
    )
    .bind(winner)
    .bind(dto.user_id)
    .bind(id)
    .execute(&mut *tx)
    .await
    .map_err(internal)?;

    // Eine parallele Aufgabe hat die Sitzung bereits beendet. Ohne diese
    // Pruefung wuerde das Rating ein zweites Mal verbucht.
    if finished.rows_affected() == 0 {
        return Err(ApiError::Conflict(format!(
            "session {id} is already finished"
        )));
    }

    // Aufgeben ist eine Niederlage fuer den eigenen Platz und ein Sieg fuer
    // den Gegner. Freundschaftsspiele und Beispieldaten bleiben ungewertet;
    // sonst aendert sich das Rating nur, wenn beide Konten bekannt sind.
    if session.friendly == 0 && session.demo == 0 {
        if let Some(winner_user) = player_id_of(&players, winner) {
            record_rating_result(&mut tx, id, winner_user, dto.user_id, &session.game_type, 1.0).await?;
            if session.game_type != "" {
                record_rating_result(&mut tx, id, winner_user, dto.user_id, "", 1.0).await?;
            }
        }
    }
    tx.commit().await.map_err(internal)?;

    Ok(Json(session_json_by_id(&pool, id).await?))
}

fn other_side(side: &str) -> Option<&'static str> {
    SIDES.iter().copied().find(|s| *s != side)
}

/* ------------------------------------------------------------------ Connect Four */

#[derive(Debug, Deserialize)]
pub struct Location {
    pub x: i64,
    pub y: i64,
}

#[derive(Debug, Deserialize)]
pub struct MoveDto {
    pub turn: i64,
    pub player: String,
    pub location: Location,
}

#[derive(Debug, Deserialize)]
pub struct GameResultDto {
    pub moves: Vec<MoveDto>,
    pub winner: String,
    /// Tatsaechliche Spielzeit ohne Pausen. Kommt aus dem Fenster, das das Brett
    /// bedient - der Server kann sie nicht selbst messen.
    #[serde(default)]
    pub duration_ms: Option<i64>,
    /// Gehostete Sitzung, die mit dieser Partie endet. Ohne Wert legt der Server
    /// eine eigene Zeile an (Partie aus `/play` ohne Sitzung).
    #[serde(default)]
    pub session_id: Option<u64>,
    /// Nur fuer Partien ohne Sitzung relevant: sie sind ohnehin ungewertet.
    /// Bei einer gehosteten Sitzung entscheidet deren `friendly`-Kennzeichen.
    #[serde(default)]
    pub friendly: Option<bool>,
}

/// Speichert eine beendete Connect-Four-Partie.
///
/// Zwei Faelle:
///  * mit `session_id`: die gehostete Sitzung wird geschlossen - `outcome`,
///    `finished_at`, `duration_ms` und `metadata_json.winner_side` kommen in
///    dieselbe Zeile, die Zuege gehoeren dazu. Sitzung und Partie sind damit
///    ein Datensatz.
///  * ohne `session_id`: eine eigene Zeile mit `metadata_json.ad_hoc`, ohne
///    Host und ohne Teilnehmer.
///
/// Beide Wege schreiben in `game_sessions`, `game_session_players` und `moves` in
/// einer Transaktion.
pub async fn record_connect_four_game(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    payload: Result<Json<GameResultDto>, JsonRejection>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let Json(dto) = payload.map_err(|e| ApiError::BadRequest(e.body_text()))?;
    user.require_play()?;
    let cells = ROWS * COLS;

    if dto.moves.is_empty() {
        return Err(ApiError::BadRequest("moves must not be empty".into()));
    }
    if dto.moves.len() > cells {
        return Err(ApiError::BadRequest(format!(
            "{} moves do not fit on a {ROWS}x{COLS} board",
            dto.moves.len()
        )));
    }

    for (i, m) in dto.moves.iter().enumerate() {
        let expected = i as i64 + 1;
        if m.turn != expected {
            return Err(ApiError::BadRequest(format!(
                "moves[{i}].turn is {}, expected {expected}",
                m.turn
            )));
        }
        if side_index(&m.player).is_none() {
            return Err(ApiError::BadRequest(format!(
                "moves[{i}].player '{}' is not a connect-four side",
                m.player
            )));
        }
        if m.location.x < 0
            || m.location.x >= COLS as i64
            || m.location.y < 0
            || m.location.y >= ROWS as i64
        {
            return Err(ApiError::BadRequest(format!(
                "moves[{i}].location is outside the board"
            )));
        }
    }

    let outcome = match dto.winner.as_str() {
        "draw" => "draw",
        "aborted" => "aborted",
        s if SIDES.contains(&s) => "win",
        other => {
            return Err(ApiError::BadRequest(format!(
                "winner '{other}' is not a side, 'draw' or 'aborted'"
            )))
        }
    };
    let winner = if outcome == "win" {
        Some(dto.winner.as_str())
    } else {
        None
    };

    validate_moves(&dto.moves, outcome, winner)?;

    let game_type_id = sqlx::query_scalar::<_, u32>("SELECT id FROM game_types WHERE name = ?")
        .bind(CONNECT_FOUR)
        .fetch_optional(&pool)
        .await
        .map_err(internal)?
        .ok_or_else(|| {
            ApiError::Internal(anyhow::anyhow!(
                "game_types has no row '{CONNECT_FOUR}' - are the migrations applied?"
            ))
        })?;

    let duration_ms = dto
        .duration_ms
        .filter(|ms| *ms >= 0)
        .map(|ms| ms as u64);

    let prepared: Vec<PreparedMove> = dto
        .moves
        .iter()
        .map(|m| PreparedMove {
            side: m.player.clone(),
            payload: json!({ "col": m.location.x, "row": m.location.y }),
        })
        .collect();

    let (session_id, ad_hoc) = persist_result(
        &pool,
        &user,
        game_type_id,
        CONNECT_FOUR,
        &prepared,
        outcome,
        winner,
        duration_ms,
        dto.session_id,
        dto.friendly,
    )
    .await?;

    Ok((
        StatusCode::CREATED,
        Json(json!({ "session_id": session_id, "outcome": outcome, "ad_hoc": ad_hoc })),
    ))
}

/* ------------------------------------------------------------- Brettspiele */

/// Ein Zug eines beliebigen Spiels, nach der Pruefung.
///
/// `side` landet zusaetzlich im JSON, damit die Leserouten die Person auch
/// dann kennen, wenn keine `user_id` am Zug haengt (Ad-hoc-Partie).
struct PreparedMove {
    side: String,
    payload: Value,
}

#[derive(Debug, Deserialize)]
pub struct BoardMoveDto {
    pub turn: i64,
    pub player: String,
    #[serde(default)]
    pub location: Option<Location>,
    #[serde(default)]
    pub payload: Option<Value>,
}

#[derive(Debug, Deserialize)]
pub struct BoardResultDto {
    pub moves: Vec<BoardMoveDto>,
    pub winner: String,
    #[serde(default)]
    pub duration_ms: Option<i64>,
    #[serde(default)]
    pub session_id: Option<u64>,
    #[serde(default)]
    pub friendly: Option<bool>,
}

/// Speichert eine beendete Partie eines beliebigen Spiels.
///
/// Die Route ist spielunabhaengig; die Regeln prueft `validate_board_moves`.
/// Das Speichern selbst teilt sich `record_connect_four_game` mit dieser
/// Funktion, damit Sitzung, Zuege und Metadaten ueberall gleich aussehen.
pub async fn record_board_game(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    path: Result<Path<String>, PathRejection>,
    payload: Result<Json<BoardResultDto>, JsonRejection>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let Path(game_name) = path.map_err(|e| ApiError::BadRequest(e.body_text()))?;
    let Json(dto) = payload.map_err(|e| ApiError::BadRequest(e.body_text()))?;
    user.require_play()?;

    let game_type_id = game_type_id(&pool, &game_name).await?;
    let game = fetch_game_type(&pool, game_type_id as u64).await?;
    let engine = game_engine(&game_name, game.rules_json.as_ref());
    let grid = grid_rules(&engine, game.rules_json.as_ref());
    let (outcome, winner) = outcome_of(&dto.winner)?;

    validate_board_moves_for(&engine, &grid, &dto.moves, outcome, winner)?;

    let prepared: Vec<PreparedMove> = dto
        .moves
        .iter()
        .map(|m| PreparedMove {
            side: m.player.clone(),
            payload: move_payload(m),
        })
        .collect();

    let duration_ms = dto
        .duration_ms
        .filter(|ms| *ms >= 0)
        .map(|ms| ms as u64);

    let (session_id, ad_hoc) = persist_result(
        &pool,
        &user,
        game_type_id,
        &game_name,
        &prepared,
        outcome,
        winner,
        duration_ms,
        dto.session_id,
        dto.friendly,
    )
    .await?;

    Ok((
        StatusCode::CREATED,
        Json(json!({ "session_id": session_id, "outcome": outcome, "ad_hoc": ad_hoc })),
    ))
}

async fn game_type_id(pool: &MySqlPool, name: &str) -> Result<u32, ApiError> {
    sqlx::query_scalar::<_, u32>("SELECT id FROM game_types WHERE name = ?")
        .bind(name)
        .fetch_optional(pool)
        .await
        .map_err(internal)?
        .ok_or_else(|| {
            ApiError::BadRequest(format!(
                "unknown game type '{name}' - are the migrations applied?"
            ))
        })
}

/// `winner` aus dem Wire-Format in `(outcome, winner_side)` uebersetzen.
fn outcome_of(winner: &str) -> Result<(&str, Option<&str>), ApiError> {
    match winner {
        "draw" => Ok(("draw", None)),
        "aborted" => Ok(("aborted", None)),
        side if SIDES.contains(&side) => Ok(("win", Some(side))),
        other => Err(ApiError::BadRequest(format!(
            "winner '{other}' is not a side, 'draw' or 'aborted'"
        ))),
    }
}

/// Spielspezifische Angaben plus optionale Rasterposition.
fn move_payload(m: &BoardMoveDto) -> Value {
    let mut payload = m
        .payload
        .clone()
        .unwrap_or_else(|| json!({}));
    if let Value::Object(ref mut map) = payload {
        if let Some(location) = &m.location {
            map.entry("col").or_insert_with(|| json!(location.x));
            map.entry("row").or_insert_with(|| json!(location.y));
        }
    }
    payload
}

/// Speichert Zuege und schliesst entweder die gehostete Sitzung oder legt
/// eine Ad-hoc-Zeile an. Beide Wege laufen in einer Transaktion.
#[allow(clippy::too_many_arguments)]
async fn persist_result(
    pool: &MySqlPool,
    user: &CurrentUser,
    game_type_id: u32,
    game_name: &str,
    moves: &[PreparedMove],
    outcome: &str,
    winner: Option<&str>,
    duration_ms: Option<u64>,
    session_id: Option<u64>,
    friendly: Option<bool>,
) -> Result<(u64, bool), ApiError> {
    let mut tx = pool.begin().await.map_err(internal)?;
    // Ad-hoc-Partien ohne Sitzung sind anonym und damit nie gewertet. Bei einer
    // gehosteten Sitzung entscheiden `friendly` und `demo` darueber.
    let mut rate = false;

    let (session_id, ad_hoc, players) = match session_id {
        // Gehostete Sitzung schliessen.
        Some(session_id) => {
            let session = sqlx::query_as::<_, Session>(&format!("{SESSION_COLUMNS} WHERE s.id = ?"))
                .bind(session_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(internal)?
                .ok_or_else(|| ApiError::NotFound(format!("no session with id {session_id}")))?;
            if session.game_type != game_name {
                return Err(ApiError::BadRequest(format!(
                    "session {session_id} is not a {game_name} session"
                )));
            }
            if session.outcome.is_some() {
                return Err(ApiError::BadRequest(format!(
                    "session {session_id} is already finished"
                )));
            }

            // Nur Mitwirkende, der Host oder ein Admin duerfen das Ergebnis
            // dieser Sitzung speichern.
            let players = fetch_players_in(&mut tx, session_id).await?;
            let is_seated = players
                .iter()
                .any(|player| player.user_id == Some(user.id));
            if !user.is_admin() && session.host_id != Some(user.id) && !is_seated {
                return Err(ApiError::Forbidden(
                    "only participants, the host or an admin may record this session".into(),
                ));
            }

            // Die Pausenzeit steht schon in metadata_json, sie wird beim
            // Fortsetzen fortgeschrieben - hier bleibt sie unangetastet.
            sqlx::query(
                "UPDATE game_sessions
                 SET outcome = ?,
                     finished_at = UTC_TIMESTAMP(),
                     duration_ms = ?,
                     metadata_json = ? 
                 WHERE id = ? AND outcome IS NULL",
            )
            .bind(outcome)
            .bind(duration_ms)
            .bind(finished_metadata(session.metadata_json.as_ref(), winner))
            .bind(session_id)
            .execute(&mut *tx)
            .await
            .map_err(internal)?;

            // Nur gewertete Partien veraendern die Wertung. Freundschaftsspiele
            // und Beispieldaten bleiben bewusst aussen vor.
            rate = session.friendly == 0 && session.demo == 0;

            (session_id, false, players)
        }
        // Partie ohne Sitzung: eigene Zeile, anonym.
        None => {
            let mut metadata = json!({
                "ad_hoc": true,
                "created_by": user.id,
                // Ohne feste Plaetze gibt es keine Wertung; das Kennzeichen
                // macht das auch in der Oberflaeche sichtbar.
                "friendly": friendly.unwrap_or(true),
            });
            if let Some(side) = winner {
                metadata["winner_side"] = json!(side);
            }

            // Fertig in einem Rutsch: `chk_session_outcome` verlangt `outcome`
            // und `finished_at` zusammen - eine offene Sitzung waere hier falsch.
            let insert = sqlx::query(
                "INSERT INTO game_sessions
                     (game_type_id, session_source, outcome, finished_at, duration_ms, metadata_json)
                 VALUES (?, 'digital', ?, UTC_TIMESTAMP(), ?, ?)",
            )
            .bind(game_type_id)
            .bind(outcome)
            .bind(duration_ms)
            .bind(metadata)
            .execute(&mut *tx)
            .await
            .map_err(internal)?;
            let session_id = insert.last_insert_id();

            // Beide Sitzplaetze immer anlegen, auch wenn eine Seite nie gezogen hat.
            for (seat, side) in SIDES.iter().enumerate() {
                sqlx::query(
                    "INSERT INTO game_session_players (session_id, seat_index, user_id, side)
                     VALUES (?, ?, NULL, ?)",
                )
                .bind(session_id)
                .bind(seat as u8)
                .bind(*side)
                .execute(&mut *tx)
                .await
                .map_err(internal)?;
            }

            let players = fetch_players_in(&mut tx, session_id).await?;
            (session_id, true, players)
        }
    };

    // Vorhandene Plaetze uebernehmen, damit `moves.player_id` gesetzt ist.
    for (index, m) in moves.iter().enumerate() {
        let mut payload = m.payload.clone();
        if let Value::Object(ref mut map) = payload {
            map.insert("side".into(), json!(m.side));
        } else {
            payload = json!({ "side": m.side, "value": payload });
        }

        sqlx::query(
            "INSERT INTO moves (session_id, move_index, player_id, move_source, payload)
             VALUES (?, ?, ?, 'manual', ?)",
        )
        .bind(session_id)
        .bind((index + 1) as u32)
        .bind(player_id_of(&players, &m.side))
        .bind(payload)
        .execute(&mut *tx)
        .await
        .map_err(internal)?;
    }

    // Beide Sitzplaetze muessen einem Konto gehoeren; bei Ad-hoc-Partien aus
    // `/play` sind sie anonym und das Rating bleibt unveraendert.
    if rate {
        record_rating_for_players(&mut tx, session_id, &players, game_name, outcome, winner).await?;
    }

    tx.commit().await.map_err(internal)?;

    Ok((session_id, ad_hoc))
}

/// `metadata_json` fuer eine geschlossene Sitzung: bestehende Angaben behalten,
/// `winner_side` setzen oder (bei Remise/Abbruch) entfernen.
///
/// Der Blindwert ist `{}` - MySQL behandelt NULL in JSON_EXTRACT wie einen
/// fehlenden Schluessel, das Verhalten ist also identisch.
fn finished_metadata(current: Option<&Value>, winner: Option<&str>) -> Value {
    let mut metadata = current
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    match winner {
        Some(side) => {
            metadata.insert("winner_side".into(), json!(side));
        }
        None => {
            metadata.remove("winner_side");
        }
    }
    Value::Object(metadata)
}

fn player_id_of(players: &[SessionPlayer], side: &str) -> Option<u64> {
    players
        .iter()
        .find(|player| player.side.as_deref() == Some(side))
        .and_then(|player| player.user_id)
}

async fn fetch_players_in(
    tx: &mut Transaction<'_, MySql>,
    session_id: u64,
) -> Result<Vec<SessionPlayer>, ApiError> {
    sqlx::query_as::<_, SessionPlayer>(
        "SELECT session_id, seat_index, user_id, side FROM game_session_players
         WHERE session_id = ? ORDER BY seat_index",
    )
    .bind(session_id)
    .fetch_all(&mut **tx)
    .await
    .map_err(internal)
}

/// Beendete Connect-Four-Partien, neueste zuerst - gehostete und spontane.
///
/// Eine gehostete Partie ist dieselbe Zeile wie ihre Sitzung (`session.id`);
/// `ad_hoc` unterscheidet sie von einer Partie aus `/play` ohne Sitzung.
///
/// `EXISTS` schliesst abgebrochene und aufgegebene Sitzungen aus: die haben
/// zwar ein `outcome`, aber keine Zuege. Ohne die Bedingung kaemen sie als
/// "Verlauf mit 0 Zuegen" zurueck, und die Oberflaeche zeichnete daraus ein
/// leeres Brett statt des Hinweises, dass gar nicht gespielt wurde.
pub async fn list_connect_four_games(
    State(pool): State<MySqlPool>,
    _user: CurrentUser,
) -> Result<Json<Value>, ApiError> {
    recorded_games(&pool, Some(CONNECT_FOUR)).await
}

/// Alle beendeten Partien, spielunabhaengig - die Historie filtert nach
/// `gameType`. Abgebrochene Sitzungen ohne Zuege bleiben aussen vor.
pub async fn list_all_games(
    State(pool): State<MySqlPool>,
    _user: CurrentUser,
) -> Result<Json<Value>, ApiError> {
    recorded_games(&pool, None).await
}

async fn recorded_games(
    pool: &MySqlPool,
    game_name: Option<&str>,
) -> Result<Json<Value>, ApiError> {
    let sessions = match game_name {
        Some(name) => {
            let sql = format!(
                "{SESSION_COLUMNS}
                 WHERE gt.name = ? AND s.outcome IS NOT NULL
                   AND EXISTS (SELECT 1 FROM moves m WHERE m.session_id = s.id)
                 ORDER BY s.started_at DESC"
            );
            sqlx::query_as::<_, Session>(&sql)
                .bind(name)
                .fetch_all(pool)
                .await
                .map_err(internal)?
        }
        None => {
            let sql = format!(
                "{SESSION_COLUMNS}
                 WHERE s.outcome IS NOT NULL
                   AND EXISTS (SELECT 1 FROM moves m WHERE m.session_id = s.id)
                 ORDER BY s.started_at DESC"
            );
            sqlx::query_as::<_, Session>(&sql)
                .fetch_all(pool)
                .await
                .map_err(internal)?
        }
    };

    let ids: Vec<u64> = sessions.iter().map(|s| s.id).collect();
    let players = fetch_players(pool, &ids).await?;
    let moves = fetch_moves(pool, &ids).await?;

    Ok(Json(json!(sessions
        .iter()
        .map(|session| json!({
            "session": session_json(session, players_of(&players, session.id)),
            "moves": moves_of(&moves, session.id),
        }))
        .collect::<Vec<Value>>())))
}

pub async fn read_connect_four_game(
    State(pool): State<MySqlPool>,
    _user: CurrentUser,
    path: Result<Path<String>, PathRejection>,
) -> Result<Json<Value>, ApiError> {
    let session_id = session_id(path)?;

    // Nur Connect-Four-Partien: sonst liefert die Route auch Sitzungen
    // anderer Spieltypen zurueck.
    let sql = format!("{SESSION_COLUMNS} WHERE s.id = ? AND gt.name = ?");
    let session = sqlx::query_as::<_, Session>(&sql)
        .bind(session_id)
        .bind(CONNECT_FOUR)
        .fetch_optional(&pool)
        .await
        .map_err(internal)?
        .ok_or_else(|| {
            ApiError::NotFound(format!("no connect-four session with id {session_id}"))
        })?;

    let players = fetch_players(&pool, &[session_id]).await?;
    let moves = fetch_moves(&pool, &[session_id]).await?;

    Ok(Json(json!({
        "session": session_json(&session, players_of(&players, session_id)),
        "moves": moves_of(&moves, session_id),
    })))
}

/// Loescht die Beispieldaten aus 20251007000001_seed_demo_session.sql.
///
/// `game_session_players` und `moves` haengen an `ON DELETE CASCADE`, die
/// Beispielpartie verschwindet also vollstaendig.
pub async fn delete_demo_data(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let result = sqlx::query("DELETE FROM game_sessions WHERE JSON_EXTRACT(metadata_json, '$.demo') = TRUE")
        .execute(&pool)
        .await
        .map_err(internal)?;
    Ok(Json(json!({ "deleted": result.rows_affected() })))
}

/* --------------------------------------------------------------- Meldungen */

#[derive(Debug, Deserialize)]
pub struct ReportFilter {
    status: Option<String>,
    reported_user_id: Option<u64>,
    reporter_id: Option<u64>,
}

/// Visualisierung der Meldungen - nur fuer Admins.
///
/// Aggregiert nach Status, Grund und Monat. Die frueheren Spieleransichten
/// sind entfallen: regulaere Konten sehen keine Meldungsdaten mehr.
pub async fn report_visualisation(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;

    let (by_status, total) = status_counts(
        &pool,
        "SELECT status, COUNT(*) FROM player_reports GROUP BY status",
        None,
        None,
    )
    .await?;

    let (submitted, _) = status_counts(
        &pool,
        "SELECT status, COUNT(*) FROM player_reports WHERE reporter_id = ? GROUP BY status",
        Some(user.id),
        None,
    )
    .await?;
    let (received, _) = status_counts(
        &pool,
        "SELECT status, COUNT(*) FROM player_reports WHERE reported_user_id = ? GROUP BY status",
        Some(user.id),
        None,
    )
    .await?;

    let reasons = grouped_counts(
        &pool,
        "SELECT reason, COUNT(*) FROM player_reports
         GROUP BY reason ORDER BY COUNT(*) DESC, reason LIMIT 8",
        None,
        None,
    )
    .await?;

    let mut months = grouped_counts(
        &pool,
        "SELECT DATE_FORMAT(created_at, '%Y-%m') AS month, COUNT(*)
         FROM player_reports GROUP BY month ORDER BY month DESC LIMIT 12",
        None,
        None,
    )
    .await?;
    months.reverse();

    let rows = sqlx::query_as::<_, (u64, String, i64)>(
        "SELECT r.reported_user_id, u.username, COUNT(*) AS count
         FROM player_reports r
         JOIN users u ON u.id = r.reported_user_id
         GROUP BY r.reported_user_id, u.username
         ORDER BY count DESC, u.username
         LIMIT 5",
    )
    .fetch_all(&pool)
    .await
    .map_err(internal)?;
    let top_reported = rows
        .iter()
        .map(|(id, username, count)| {
            json!({ "user_id": id, "username": username, "count": count })
        })
        .collect::<Vec<Value>>();

    Ok(Json(json!({
        "scope": "all",
        "total": total,
        "by_status": by_status,
        "submitted": submitted,
        "received": received,
        "by_reason": reasons
            .iter()
            .map(|(reason, count)| json!({ "reason": reason, "count": count }))
            .collect::<Vec<Value>>(),
        "by_month": months
            .iter()
            .map(|(month, count)| json!({ "month": month, "count": count }))
            .collect::<Vec<Value>>(),
        "top_reported": top_reported,
    })))
}

/// Status-Zaehler mit allen vier Status, auch wenn eine Zahl 0 ist.
async fn status_counts(
    pool: &MySqlPool,
    sql: &str,
    first: Option<u64>,
    second: Option<u64>,
) -> Result<(Value, i64), ApiError> {
    let rows = grouped_counts(pool, sql, first, second).await?;
    let mut counts = serde_json::Map::new();
    for status in ["open", "reviewed", "resolved", "dismissed"] {
        counts.insert(status.to_string(), json!(0));
    }
    let mut total = 0;
    for (status, count) in rows {
        total += count;
        counts.insert(status, json!(count));
    }
    Ok((Value::Object(counts), total))
}

/// Zwei Textspalten: Bezeichnung und Anzahl. `first`/`second` fuellen die
/// Platzhalter in `sql` in dieser Reihenfolge.
async fn grouped_counts(
    pool: &MySqlPool,
    sql: &str,
    first: Option<u64>,
    second: Option<u64>,
) -> Result<Vec<(String, i64)>, ApiError> {
    let mut query = sqlx::query_as::<_, (String, i64)>(sql);
    if let Some(value) = first {
        query = query.bind(value);
    }
    if let Some(value) = second {
        query = query.bind(value);
    }
    query.fetch_all(pool).await.map_err(internal)
}

pub async fn list_reports(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    Query(filter): Query<ReportFilter>,
) -> Result<Json<Value>, ApiError> {
    user.require_manage_reports()?;
    if let Some(status) = &filter.status {
        validate_report_status(status)?;
    }
    let mut qb = QueryBuilder::<MySql>::new(
        "SELECT id, reporter_id, reported_user_id, session_id, reason, details, status,
                admin_note, reviewed_by, created_at, updated_at, reviewed_at
         FROM player_reports WHERE 1 = 1",
    );
    if let Some(status) = &filter.status {
        qb.push(" AND status = ");
        qb.push_bind(status.clone());
    }
    if let Some(reported) = filter.reported_user_id {
        qb.push(" AND reported_user_id = ");
        qb.push_bind(reported);
    }
    if let Some(reporter) = filter.reporter_id {
        qb.push(" AND reporter_id = ");
        qb.push_bind(reporter);
    }
    qb.push(" ORDER BY created_at DESC");

    let reports = qb
        .build_query_as::<PlayerReport>()
        .fetch_all(&pool)
        .await
        .map_err(internal)?;
    Ok(Json(json!(reports)))
}

#[derive(Debug, Deserialize)]
pub struct CreateReportDto {
    reported_user_id: u64,
    session_id: Option<u64>,
    reason: String,
    details: Option<String>,
}

pub async fn create_report(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    payload: Result<Json<CreateReportDto>, JsonRejection>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let Json(dto) = payload.map_err(|e| ApiError::BadRequest(e.body_text()))?;
    // Melden darf jede angemeldete, nicht gesperrte Person. Das Verwalten
    // (lesen, pruefen, loeschen) bleibt der Administration vorbehalten.
    user.require_write()?;

    let reason = dto.reason.trim();
    if reason.is_empty() {
        return bad("reason must not be empty".into());
    }
    if reason.chars().count() > 128 {
        return bad("reason must not exceed 128 characters".into());
    }
    ensure_user_exists(&pool, dto.reported_user_id, "reported user").await?;
    if dto.reported_user_id == user.id {
        return bad("you cannot report yourself".into());
    }

    if let Some(session_id) = dto.session_id {
        require_session(&pool, session_id).await?;

        // Spieler:innen melden waehrend einer Sitzung. Gemeldet werden darf nur,
        // wer selbst an dieser Sitzung teilnimmt. Admins duerfen weiterhin
        // Meldungen ohne diese Bindung anlegen (Verwaltungsansicht).
        if !user.can_manage_reports {
            let participants = sqlx::query_scalar::<_, u64>(
                "SELECT user_id FROM game_session_players
                 WHERE session_id = ? AND user_id IS NOT NULL",
            )
            .bind(session_id)
            .fetch_all(&pool)
            .await
            .map_err(internal)?;

            if !participants.contains(&user.id) {
                return Err(ApiError::Forbidden(
                    "only participants of this session may report a player".into(),
                ));
            }
            if !participants.contains(&dto.reported_user_id) {
                return bad("reported user is not a participant of this session".into());
            }
        }
    } else if !user.can_manage_reports {
        return bad("session_id is required to report a player".into());
    }

    // Eine offene Meldung pro Person und Sitzung genuegt: sonst entstehen aus
    // einem einzigen Vorfall beliebig viele Eintraege in der Verwaltung.
    if !user.can_manage_reports {
        let open_duplicate = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM player_reports
             WHERE reporter_id = ? AND reported_user_id = ? AND session_id = ?
               AND status = 'open'",
        )
        .bind(user.id)
        .bind(dto.reported_user_id)
        .bind(dto.session_id)
        .fetch_one(&pool)
        .await
        .map_err(internal)?;
        if open_duplicate > 0 {
            return Err(ApiError::Conflict(
                "this player has already been reported for this session".into(),
            ));
        }
    }

    // Der Melder ist immer die angemeldete Person; `reporter_id` aus dem Body
    // wird bewusst ignoriert.
    let insert = sqlx::query(
        "INSERT INTO player_reports
            (reporter_id, reported_user_id, session_id, reason, details, status)
         VALUES (?, ?, ?, ?, ?, 'open')",
    )
    .bind(user.id)
    .bind(dto.reported_user_id)
    .bind(dto.session_id)
    .bind(reason)
    .bind(dto.details)
    .execute(&pool)
    .await
    .map_err(internal)?;
    let id = insert.last_insert_id();

    let report = fetch_report(&pool, id).await?;
    Ok((StatusCode::CREATED, Json(json!(report))))
}

pub async fn read_report(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
) -> Result<Json<Value>, ApiError> {
    user.require_manage_reports()?;
    let id = path_id(id)?;
    let report = fetch_report(&pool, id).await?;
    Ok(Json(json!(report)))
}

#[derive(Debug, Deserialize)]
pub struct UpdateReportDto {
    status: Option<String>,
    admin_note: Option<String>,
}

pub async fn update_report(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
    payload: Result<Json<UpdateReportDto>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    user.require_manage_reports()?;
    let id = path_id(id)?;
    let Json(dto) = payload.map_err(|e| ApiError::BadRequest(e.body_text()))?;

    // Die Meldung muss existieren, bevor etwas geaendert wird.
    let report = fetch_report(&pool, id).await?;

    if let Some(status) = &dto.status {
        validate_report_status(status)?;
    }

    // Das Annehmen einer Meldung sperrt das gemeldete Konto. Beides gehoert in
    // eine Transaktion, damit eine Meldung nie angenommen wird, ohne dass die
    // Sperre greift.
    let accepted = dto.status.as_deref() == Some("resolved");
    if accepted && report.reported_user_id == user.id {
        return bad("admins cannot lock their own account".into());
    }

    let mut tx = pool.begin().await.map_err(internal)?;

    match dto.status.as_deref() {
        Some("open") => {
            sqlx::query(
                "UPDATE player_reports
                 SET status = 'open',
                     admin_note = COALESCE(?, admin_note),
                     reviewed_by = ?,
                     reviewed_at = NULL
                 WHERE id = ?",
            )
            .bind(dto.admin_note)
            .bind(user.id)
            .bind(id)
            .execute(&mut *tx)
            .await
            .map_err(internal)?;
        }
        Some(status) => {
            sqlx::query(
                "UPDATE player_reports
                 SET status = ?,
                     admin_note = COALESCE(?, admin_note),
                     reviewed_by = ?,
                     reviewed_at = UTC_TIMESTAMP()
                 WHERE id = ?",
            )
            .bind(status)
            .bind(dto.admin_note)
            .bind(user.id)
            .bind(id)
            .execute(&mut *tx)
            .await
            .map_err(internal)?;
        }
        None => {
            sqlx::query(
                "UPDATE player_reports
                 SET admin_note = COALESCE(?, admin_note),
                     reviewed_by = ?
                 WHERE id = ?",
            )
            .bind(dto.admin_note)
            .bind(user.id)
            .bind(id)
            .execute(&mut *tx)
            .await
            .map_err(internal)?;
        }
    }

    if accepted {
        lock_reported_user(&mut tx, &report).await?;
    } else if dto.status.is_some() {
        // Wird eine angenommene Meldung wieder geoeffnet, erneut geprueft oder
        // verworfen, faellt die von ihr gesetzte Sperre wieder weg. Andere
        // Sperren bleiben unberuehrt, weil nur der Meldungs-Marker passt.
        unlock_reported_user(&mut tx, &report).await?;
    }

    tx.commit().await.map_err(internal)?;

    let report = fetch_report(&pool, id).await?;
    Ok(Json(json!(report)))
}

/// Praefix, an dem eine von dieser Meldung gesetzte Sperre erkennbar ist.
fn report_lock_marker(report: &PlayerReport) -> String {
    format!("Report #{} accepted:", report.id)
}

/// Grund der Sperre; passt in `users.locked_reason` (VARCHAR(255)).
fn report_lock_reason(report: &PlayerReport) -> String {
    // Spaltenbreite von `users.locked_reason`.
    const MAX_REASON_LEN: usize = 255;

    let mut reason = format!("{} {}", report_lock_marker(report), report.reason);
    if reason.chars().count() > MAX_REASON_LEN {
        reason = reason.chars().take(MAX_REASON_LEN).collect();
    }
    reason
}

/// Sperrt das gemeldete Konto, nachdem eine Meldung angenommen wurde.
///
/// Die Sperre ist unbefristet (`locked_until = NULL`) und laesst sich ueber die
/// Benutzerverwaltung oder durch Verwerfen/Zuruecknehmen der Meldung wieder
/// aufheben. `locked_reason` nennt die Meldung, damit die Herkunft der Sperre
/// nachvollziehbar bleibt.
async fn lock_reported_user(
    tx: &mut Transaction<'_, MySql>,
    report: &PlayerReport,
) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE users
         SET is_locked = TRUE, locked_until = NULL, locked_reason = ?
         WHERE id = ?",
    )
    .bind(report_lock_reason(report))
    .bind(report.reported_user_id)
    .execute(&mut **tx)
    .await
    .map_err(internal)?;
    Ok(())
}

/// Hebt eine Sperre wieder auf, wenn sie von dieser Meldung stammt.
async fn unlock_reported_user(
    tx: &mut Transaction<'_, MySql>,
    report: &PlayerReport,
) -> Result<(), ApiError> {
    let marker = report_lock_marker(report);
    sqlx::query(
        "UPDATE users
         SET is_locked = FALSE, locked_until = NULL, locked_reason = NULL
         WHERE id = ? AND LEFT(locked_reason, CHAR_LENGTH(?)) = ?",
    )
    .bind(report.reported_user_id)
    .bind(&marker)
    .bind(&marker)
    .execute(&mut **tx)
    .await
    .map_err(internal)?;
    Ok(())
}

pub async fn delete_report(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
) -> Result<Json<Value>, ApiError> {
    user.require_manage_reports()?;
    let id = path_id(id)?;
    let report = fetch_report(&pool, id).await?;

    let mut tx = pool.begin().await.map_err(internal)?;
    let result = sqlx::query("DELETE FROM player_reports WHERE id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(internal)?;
    // Auch das Loeschen nimmt eine von dieser Meldung gesetzte Sperre zurueck.
    unlock_reported_user(&mut tx, &report).await?;
    tx.commit().await.map_err(internal)?;

    Ok(Json(json!({ "deleted": result.rows_affected() })))
}

/* ----------------------------------------------------------- Administration */

pub async fn list_admin_users(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let users = sqlx::query_as::<_, AdminUser>(
        "SELECT id, username, email, role, is_locked,
                CAST(DATE_FORMAT(locked_until, '%Y-%m-%dT%H:%i:%sZ') AS CHAR) AS locked_until,
                locked_reason,
                CAST(DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%sZ') AS CHAR) AS created_at
         FROM users ORDER BY id",
    )
    .fetch_all(&pool)
    .await
    .map_err(internal)?;
    Ok(Json(json!(users)))
}

#[derive(Debug, Deserialize)]
pub struct UpdateUserDto {
    role: Option<String>,
    is_locked: Option<bool>,
    /// RFC 3339; nur relevant, wenn `is_locked = true`. Fehlt der Wert, gilt
    /// die Sperre unbefristet.
    locked_until: Option<String>,
    locked_reason: Option<String>,
}

pub async fn update_admin_user(
    State(pool): State<MySqlPool>,
    user: CurrentUser,
    id: Result<Path<String>, PathRejection>,
    payload: Result<Json<UpdateUserDto>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let id = path_id(id)?;
    let Json(dto) = payload.map_err(|e| ApiError::BadRequest(e.body_text()))?;

    let target = fetch_admin_user(&pool, id).await?;

    let role = dto.role.unwrap_or_else(|| target.role.clone());
    if !matches!(role.as_str(), "admin" | "host" | "player") {
        return bad(format!("unknown role '{role}'"));
    }

    let is_locked = dto.is_locked.unwrap_or(target.is_locked);
    // Beim Entsperren werden Ablaufzeit und Grund immer mit entfernt; sonst
    // verletzt `chk_users_lock_window` die Kombination.
    let locked_until = if !is_locked {
        None
    } else if let Some(value) = dto.locked_until.as_deref() {
        Some(parse_locked_until(value)?)
    } else if target.is_locked {
        target
            .locked_until
            .as_deref()
            .map(parse_locked_until)
            .transpose()?
    } else {
        None
    };
    let locked_reason = if is_locked {
        dto.locked_reason.or(target.locked_reason.clone())
    } else {
        None
    };

    // Admins duerfen sich nicht selbst aussperren oder degradieren - sonst
    // gibt es am Ende niemanden mehr, der Rollen vergeben kann.
    if id == user.id {
        if role != "admin" {
            return bad("admins cannot remove their own admin role".into());
        }
        if is_locked {
            return bad("admins cannot lock their own account".into());
        }
    }

    sqlx::query(
        "UPDATE users
         SET role = ?, is_locked = ?, locked_until = ?, locked_reason = ?
         WHERE id = ?",
    )
    .bind(&role)
    .bind(is_locked)
    .bind(locked_until)
    .bind(&locked_reason)
    .bind(id)
    .execute(&pool)
    .await
    .map_err(internal)?;

    // Beim Entsperren beginnt die Zaehlung wieder bei null; sonst wuerde der
    // erste Fehlversuch nach einer Admin-Sperre sofort wieder sperren.
    if !is_locked {
        sqlx::query("UPDATE users SET failed_attempts = 0, last_failed_at = NULL WHERE id = ?")
            .bind(id)
            .execute(&pool)
            .await
            .map_err(internal)?;
    }

    Ok(Json(json!(fetch_admin_user(&pool, id).await?)))
}

fn parse_locked_until(value: &str) -> Result<NaiveDateTime, ApiError> {
    chrono::DateTime::parse_from_rfc3339(value)
        .map(|datetime| datetime.naive_utc())
        .map_err(|_| ApiError::BadRequest("locked_until must be an RFC 3339 timestamp".into()))
}

async fn fetch_admin_user(pool: &MySqlPool, id: u64) -> Result<AdminUser, ApiError> {
    sqlx::query_as::<_, AdminUser>(
        "SELECT id, username, email, role, is_locked,
                CAST(DATE_FORMAT(locked_until, '%Y-%m-%dT%H:%i:%sZ') AS CHAR) AS locked_until,
                locked_reason,
                CAST(DATE_FORMAT(created_at, '%Y-%m-%dT%H:%i:%sZ') AS CHAR) AS created_at
         FROM users WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
    .map_err(internal)?
    .ok_or_else(|| ApiError::NotFound(format!("no user with id {id}")))
}

/* --------------------------------------------------------------- Meldungen */

async fn fetch_report(pool: &MySqlPool, id: u64) -> Result<PlayerReport, ApiError> {
    sqlx::query_as::<_, PlayerReport>(
        "SELECT id, reporter_id, reported_user_id, session_id, reason, details, status,
                admin_note, reviewed_by, created_at, updated_at, reviewed_at
         FROM player_reports WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
    .map_err(internal)?
    .ok_or_else(|| ApiError::NotFound(format!("no report with id {id}")))
}

fn validate_report_status(status: &str) -> Result<(), ApiError> {
    match status {
        "open" | "reviewed" | "resolved" | "dismissed" => Ok(()),
        other => Err(ApiError::BadRequest(format!("unknown report status '{other}'"))),
    }
}

async fn ensure_user_exists(pool: &MySqlPool, id: u64, role: &str) -> Result<(), ApiError> {
    let exists = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM users WHERE id = ?")
        .bind(id)
        .fetch_one(pool)
        .await
        .map_err(internal)?;
    if exists == 0 {
        return Err(ApiError::NotFound(format!("no {role} with id {id}")));
    }
    Ok(())
}

/// Kennung aus dem Pfad fuer Meldungen (Zahl).
fn path_id(path: Result<Path<String>, PathRejection>) -> Result<u64, ApiError> {
    let Path(raw) = path.map_err(|e| ApiError::BadRequest(e.body_text()))?;
    raw.parse()
        .map_err(|_| ApiError::NotFound(format!("no report with id '{raw}'")))
}

/* ------------------------------------------------------------ Brettpruefung */

fn side_index(player: &str) -> Option<usize> {
    SIDES.iter().position(|s| *s == player)
}

/// Bildet der Stein auf (row, col) mit `side` eine Viererreihe?
fn makes_four(board: &Board, row: usize, col: usize, side: usize) -> bool {
    const DIRS: [(i32, i32); 4] = [(0, 1), (1, 0), (1, 1), (1, -1)];
    for (dr, dc) in DIRS {
        let mut count = 1;
        for sign in [1i32, -1] {
            let mut r = row as i32 + dr * sign;
            let mut c = col as i32 + dc * sign;
            while r >= 0
                && r < ROWS as i32
                && c >= 0
                && c < COLS as i32
                && board[r as usize][c as usize] == Some(side)
            {
                count += 1;
                r += dr * sign;
                c += dc * sign;
            }
        }
        if count >= 4 {
            return true;
        }
    }
    false
}

/// Spielt die Partie nach und prueft, dass sie regelkonform ist und zum
/// gemeldeten Ergebnis passt. Erwartet bereits geprueftes `turn`, `player`
/// und Positionen im Brett (siehe `record_connect_four_game`).
///
/// Welche Zeile "unten" ist, wird aus dem ersten Stein abgeleitet (Zeile 0
/// oder Zeile ROWS-1), damit es egal ist, ob das Frontend von oben oder
/// von unten zaehlt.
fn validate_moves(
    moves: &[MoveDto],
    outcome: &str,
    winner: Option<&str>,
) -> Result<(), ApiError> {
    let mut board: Board = [[None; COLS]; ROWS];
    let mut filled = [0usize; COLS];
    let mut bottom_is_zero = true;
    let mut winning_move: Option<usize> = None;
    let mut prev_side: Option<usize> = None;

    for (i, m) in moves.iter().enumerate() {
        if winning_move.is_some() {
            return bad(format!(
                "moves[{i}] comes after the game was already won"
            ));
        }
        let Some(side) = side_index(&m.player) else {
            return bad(format!(
                "moves[{i}].player '{}' is not a connect-four side",
                m.player
            ));
        };
        if prev_side == Some(side) {
            return bad(format!("moves[{i}]: '{}' moved twice in a row", m.player));
        }

        let col = m.location.x as usize;
        let row = m.location.y as usize;

        if i == 0 {
            bottom_is_zero = match row {
                0 => true,
                r if r == ROWS - 1 => false,
                _ => {
                    return bad(
                        "moves[0]: the first disc must land on the bottom row".into(),
                    )
                }
            };
        }

        let stacked = filled[col];
        if stacked >= ROWS {
            return bad(format!("moves[{i}]: column {col} is already full"));
        }
        let expected_row = if bottom_is_zero {
            stacked
        } else {
            ROWS - 1 - stacked
        };
        if row != expected_row {
            return bad(format!(
                "moves[{i}]: a disc in column {col} lands on row {expected_row}, not {row}"
            ));
        }

        board[row][col] = Some(side);
        filled[col] += 1;
        prev_side = Some(side);

        if makes_four(&board, row, col, side) {
            winning_move = Some(i);
        }
    }

    let last = moves.len() - 1;
    match outcome {
        "win" => {
            if winning_move != Some(last) {
                return bad("the last move does not complete four in a row".into());
            }
            if prev_side.map(|s| SIDES[s]) != winner {
                return bad(
                    "the winner must be the side that played the last move".into(),
                );
            }
        }
        "draw" => {
            if winning_move.is_some() {
                return bad("a game with four in a row is not a draw".into());
            }
        }
        _ => {
            if winning_move.is_some() {
                return bad("a game that was won cannot be aborted".into());
            }
        }
    }
    Ok(())
}

/* ---------------------------------------------------- Brettspiele: Pruefung */

fn payload_i64(m: &BoardMoveDto, key: &str) -> Option<i64> {
    m.payload.as_ref()?.get(key)?.as_i64()
}

fn payload_str<'a>(m: &'a BoardMoveDto, key: &str) -> Option<&'a str> {
    m.payload.as_ref()?.get(key)?.as_str()
}

fn payload_pair(m: &BoardMoveDto, key: &str) -> Option<(i64, i64)> {
    let pair = m.payload.as_ref()?.get(key)?.as_array()?;
    if pair.len() != 2 {
        return None;
    }
    Some((pair[0].as_i64()?, pair[1].as_i64()?))
}

/// Brettparameter einer Raster-Vorlage. `win_length` zaehlt zusammenhaengende
/// Felder, `gravity` laesst Steine in die unterste freie Zeile fallen.
#[derive(Clone, Copy)]
struct GridRules {
    rows: i64,
    cols: i64,
    win_length: i64,
    gravity: bool,
}

/// Engine eines Spiels: aus `rules_json.engine`, sonst aus dem fest
/// eingebauten Namen. So bleiben alte Kataloge ohne Regeln unveraendert.
fn game_engine(game_name: &str, rules: Option<&Value>) -> String {
    rules
        .and_then(|rules| rules.get("engine"))
        .and_then(Value::as_str)
        .unwrap_or_else(|| match game_name {
            "tictactoe" => "grid",
            "memory" => "memory",
            "schach" => "chess",
            "mensch-aergere-dich-nicht" => "mensch",
            "connect-four" => "connect-four",
            _ => "grid",
        })
        .to_string()
}

fn grid_rules(engine: &str, rules: Option<&Value>) -> GridRules {
    let (default_rows, default_cols, default_win, default_gravity) = match engine {
        "connect-four" => (6, 7, 4, true),
        "memory" => (4, 4, 3, false),
        "chess" => (8, 8, 3, false),
        _ => (3, 3, 3, false),
    };
    let mut grid = GridRules {
        rows: default_rows,
        cols: default_cols,
        win_length: default_win,
        gravity: default_gravity,
    };

    let Some(rules) = rules else {
        return grid;
    };
    if let Some(board) = rules.get("board").and_then(Value::as_object) {
        if let Some(rows) = board.get("rows").and_then(Value::as_u64) {
            grid.rows = rows as i64;
        }
        if let Some(cols) = board.get("cols").and_then(Value::as_u64) {
            grid.cols = cols as i64;
        }
    }
    if let Some(win_length) = rules.get("win_length").and_then(Value::as_u64) {
        grid.win_length = win_length as i64;
    }
    if let Some(gravity) = rules.get("gravity").and_then(Value::as_bool) {
        grid.gravity = gravity;
    }
    grid
}

/// Prueft einen Zugverlauf gegen eine konfigurierbare Raster-Engine.
fn validate_grid(
    rules: &GridRules,
    moves: &[BoardMoveDto],
    outcome: &str,
    winner: Option<&str>,
) -> Result<(), ApiError> {
    let cells = (rules.rows * rules.cols) as usize;
    let mut board = vec![None::<usize>; cells];
    let mut winning_move: Option<usize> = None;

    for (i, m) in moves.iter().enumerate() {
        if winning_move.is_some() {
            return bad(format!("moves[{i}] comes after the game was already won"));
        }
        let expected = if i % 2 == 0 { 0 } else { 1 };
        if side_index(&m.player) != Some(expected) {
            return bad(format!("moves[{i}]: '{}' is not the side to move", m.player));
        }

        let index = if rules.gravity {
            let col = payload_i64(m, "col")
                .or_else(|| m.location.as_ref().map(|l| l.x))
                .ok_or_else(|| ApiError::BadRequest(format!("moves[{i}] has no column")))?;
            if !(0..rules.cols).contains(&col) {
                return bad(format!("moves[{i}].col is outside the board"));
            }
            let row = (0..rules.rows)
                .rev()
                .find(|row| board[(row * rules.cols + col) as usize].is_none());
            let Some(row) = row else {
                return bad(format!("moves[{i}]: column {col} is full"));
            };
            (row * rules.cols + col) as usize
        } else {
            let cell = payload_i64(m, "cell")
                .or_else(|| m.location.as_ref().map(|l| l.y * rules.cols + l.x))
                .ok_or_else(|| ApiError::BadRequest(format!("moves[{i}] has no cell")))?;
            if !(0..cells as i64).contains(&cell) {
                return bad(format!("moves[{i}].cell is outside the board"));
            }
            cell as usize
        };

        if board[index].is_some() {
            return bad(format!("moves[{i}]: cell {index} is already taken"));
        }

        board[index] = Some(expected);
        if grid_line(&board, rules, index, expected) {
            winning_move = Some(i);
        }
    }

    let last = moves.len() - 1;
    match outcome {
        "win" => {
            if winning_move != Some(last) {
                return bad(format!(
                    "the last move does not complete {} in a row",
                    rules.win_length
                ));
            }
            if side_index(&moves[last].player).map(|side| SIDES[side]) != winner {
                return bad("the winner must be the side that played the last move".into());
            }
        }
        "draw" => {
            if winning_move.is_some() {
                return bad("a game with a completed line is not a draw".into());
            }
            if board.iter().any(Option::is_none) {
                return bad("a draw needs a full board".into());
            }
        }
        _ => {
            if winning_move.is_some() {
                return bad("a game that was won cannot be aborted".into());
            }
        }
    }

    Ok(())
}

/// Zaehlt ab dem zuletzt gesetzten Feld in alle vier Richtungen.
fn grid_line(board: &[Option<usize>], rules: &GridRules, index: usize, side: usize) -> bool {
    let row = index as i64 / rules.cols;
    let col = index as i64 % rules.cols;
    const DIRECTIONS: [(i64, i64); 4] = [(0, 1), (1, 0), (1, 1), (1, -1)];

    DIRECTIONS.iter().any(|(dr, dc)| {
        let mut count = 1;
        for sign in [1, -1] {
            let mut r = row + dr * sign;
            let mut c = col + dc * sign;
            while r >= 0 && r < rules.rows && c >= 0 && c < rules.cols {
                let cell = board[(r * rules.cols + c) as usize];
                if cell != Some(side) {
                    break;
                }
                count += 1;
                r += dr * sign;
                c += dc * sign;
            }
        }
        count >= rules.win_length
    })
}

/// Kompatibilitaets-Huelle fuer die fest eingebauten Spiele und die Tests.
#[cfg_attr(not(test), allow(dead_code))]
fn validate_board_moves(
    game_name: &str,
    moves: &[BoardMoveDto],
    outcome: &str,
    winner: Option<&str>,
) -> Result<(), ApiError> {
    let engine = game_engine(game_name, None);
    let grid = grid_rules(&engine, None);
    validate_board_moves_for(&engine, &grid, moves, outcome, winner)
}

fn validate_board_moves_for(
    engine: &str,
    grid: &GridRules,
    moves: &[BoardMoveDto],
    outcome: &str,
    winner: Option<&str>,
) -> Result<(), ApiError> {
    if moves.is_empty() {
        return bad("moves must not be empty".into());
    }
    if moves.len() > 4096 {
        return bad("too many moves".into());
    }

    for (i, m) in moves.iter().enumerate() {
        let expected = i as i64 + 1;
        if m.turn != expected {
            return bad(format!("moves[{i}].turn is {}, expected {expected}", m.turn));
        }
        if side_index(&m.player).is_none() {
            return bad(format!("moves[{i}].player '{}' is not a side", m.player));
        }
        if let Some(location) = &m.location {
            if location.x < 0 || location.y < 0 {
                return bad(format!("moves[{i}].location is negative"));
            }
        }
    }

    match engine {
        "grid" | "connect-four" => validate_grid(grid, moves, outcome, winner),
        "memory" => validate_memory(moves, outcome, winner),
        "chess" => validate_coordinate_game(moves, 8, outcome, winner),
        "mensch" => validate_mensch(moves, outcome, winner),
        other => bad(format!("no validator for game engine '{other}'")),
    }
}

/// Memory: jeder Flip ist ein Zug. Bei einem Paar bleibt dieselbe Person am
/// Zug, deshalb wird hier nicht strikt abgewechselt. Der Verlauf enthaelt die
/// Karte und ihr Symbol; damit laesst sich das Deck nachspielen.
fn validate_memory(
    moves: &[BoardMoveDto],
    outcome: &str,
    winner: Option<&str>,
) -> Result<(), ApiError> {
    let mut matched = [false; 16];
    let mut card_symbol: [Option<String>; 16] = std::array::from_fn(|_| None);
    // Eine Karte darf mehrfach aufgedeckt werden, solange sie noch nicht
    // gefunden ist. Ein Symbol gehoert aber zu hoechstens zwei Karten.
    let mut symbol_cards: HashMap<String, Vec<usize>> = HashMap::new();
    let mut flipped: Vec<usize> = Vec::new();
    let mut turn = 0usize;
    let mut scores = [0usize; 2];

    for (i, m) in moves.iter().enumerate() {
        let side = side_index(&m.player)
            .ok_or_else(|| ApiError::BadRequest(format!("moves[{i}] has no side")))?;
        if side != turn {
            return bad(format!("moves[{i}]: '{}' is not the side to move", m.player));
        }

        let card = payload_i64(m, "card")
            .ok_or_else(|| ApiError::BadRequest(format!("moves[{i}] has no card")))?;
        if !(0..16).contains(&card) {
            return bad(format!("moves[{i}].card is outside the board"));
        }
        let card = card as usize;
        if matched[card] {
            return bad(format!("moves[{i}]: card {card} was already matched"));
        }
        if flipped.contains(&card) {
            return bad(format!("moves[{i}]: card {card} was flipped twice in one turn"));
        }

        let symbol = payload_str(m, "symbol")
            .ok_or_else(|| ApiError::BadRequest(format!("moves[{i}] has no symbol")))?;
        if !matches!(symbol, "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H") {
            return bad(format!("moves[{i}].symbol '{symbol}' is not A-H"));
        }
        match &card_symbol[card] {
            Some(previous) if previous != symbol => {
                return bad(format!("moves[{i}]: card {card} changed its symbol"));
            }
            None => card_symbol[card] = Some(symbol.to_string()),
            _ => {}
        }

        let cards = symbol_cards.entry(symbol.to_string()).or_default();
        if !cards.contains(&card) {
            cards.push(card);
            if cards.len() > 2 {
                return bad(format!("symbol {symbol} belongs to more than two cards"));
            }
        }

        flipped.push(card);
        if flipped.len() == 2 {
            let first = flipped[0];
            let second = flipped[1];
            let first_symbol = card_symbol[first].as_deref().unwrap_or("");
            if first_symbol == symbol {
                matched[first] = true;
                matched[second] = true;
                scores[side] += 1;
            } else {
                turn = 1 - turn;
            }
            flipped.clear();
        }
    }

    match outcome {
        "win" | "draw" => {
            if flipped.len() != 0 {
                return bad("a finished memory game cannot end after one card".into());
            }
            if matched.iter().any(|value| !value) {
                return bad("a finished memory game needs all pairs".into());
            }
            for symbol in ["A", "B", "C", "D", "E", "F", "G", "H"] {
                if symbol_cards.get(symbol).map_or(0, Vec::len) != 2 {
                    return bad(format!("symbol {symbol} does not appear exactly twice"));
                }
            }
            match outcome {
                "win" => {
                    let expected = winner
                        .and_then(side_index)
                        .ok_or_else(|| ApiError::BadRequest("the winner is missing".into()))?;
                    let actual = if scores[0] == scores[1] {
                        None
                    } else if scores[0] > scores[1] {
                        Some(0)
                    } else {
                        Some(1)
                    };
                    if actual != Some(expected) {
                        return bad("the winner does not have the most pairs".into());
                    }
                }
                _ => {
                    if scores[0] != scores[1] {
                        return bad("a memory draw needs equal scores".into());
                    }
                }
            }
        }
        _ => {}
    }

    Ok(())
}

/// Schach: abwechselnd, von/nach im Brett. Die vollen Regeln
/// (Rochade, Matt) prueft das Frontend; hier zaehlt, dass der
/// gespeicherte Verlauf in sich stimmig ist.
fn validate_coordinate_game(
    moves: &[BoardMoveDto],
    size: i64,
    outcome: &str,
    winner: Option<&str>,
) -> Result<(), ApiError> {
    for (i, m) in moves.iter().enumerate() {
        let expected = if i % 2 == 0 { "red" } else { "yellow" };
        if m.player != expected {
            return bad(format!("moves[{i}]: '{}' is not the side to move", m.player));
        }
        let from = payload_pair(m, "from")
            .ok_or_else(|| ApiError::BadRequest(format!("moves[{i}] has no from")))?;
        let to = payload_pair(m, "to")
            .ok_or_else(|| ApiError::BadRequest(format!("moves[{i}] has no to")))?;

        for (label, (row, col)) in [("from", from), ("to", to)] {
            if row < 0 || row >= size || col < 0 || col >= size {
                return bad(format!(
                    "moves[{i}].{label} is outside the {size}x{size} board"
                ));
            }
        }
        if from == to {
            return bad(format!("moves[{i}]: from and to are the same square"));
        }
    }

    if outcome == "win" {
        if winner.is_none() {
            return bad("the winner is missing".into());
        }
        if moves.last().map(|m| m.player.as_str()) != winner {
            return bad("the winner must be the side that played the last move".into());
        }
    }

    Ok(())
}

/// Mensch aergere dich nicht: keine strikte Abwechslung, weil eine Sechs einen
/// weiteren Zug erlaubt. Geprueft werden Wuerfel, Figur und ein stimmiges Ende.
fn validate_mensch(
    moves: &[BoardMoveDto],
    outcome: &str,
    winner: Option<&str>,
) -> Result<(), ApiError> {
    let mut home = [0usize; 2];

    for (i, m) in moves.iter().enumerate() {
        let side = side_index(&m.player)
            .ok_or_else(|| ApiError::BadRequest(format!("moves[{i}] has no side")))?;

        let dice = payload_i64(m, "dice")
            .ok_or_else(|| ApiError::BadRequest(format!("moves[{i}] has no dice")))?;
        if !(1..=6).contains(&dice) {
            return bad(format!("moves[{i}].dice is not between 1 and 6"));
        }

        let token = payload_i64(m, "token")
            .ok_or_else(|| ApiError::BadRequest(format!("moves[{i}] has no token")))?;
        if !(0..4).contains(&token) {
            return bad(format!("moves[{i}].token is not between 0 and 3"));
        }

        if payload_str(m, "to") == Some("home") {
            home[side] += 1;
            if home[side] > 4 {
                return bad(format!("moves[{i}]: more than four tokens are home"));
            }
        }
    }

    match outcome {
        "win" => {
            let expected = winner
                .and_then(side_index)
                .ok_or_else(|| ApiError::BadRequest("the winner is missing".into()))?;
            if home[expected] != 4 {
                return bad("the winner must have all four tokens home".into());
            }
            if moves.last().map(|m| m.player.as_str()) != winner {
                return bad("the winner must be the side that played the last move".into());
            }
        }
        "draw" => return bad("Mensch aergere dich nicht has no draw".into()),
        _ => {}
    }

    Ok(())
}

const PASSWORD_ITERATIONS: u32 = 100_000;

fn hash_password(password: &str) -> String {
    let mut salt = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut salt);
    let salt_hex = hex_encode(salt);
    let hash_hex = hash_with_salt(password, &salt, PASSWORD_ITERATIONS);
    format!("sha256${PASSWORD_ITERATIONS}${salt_hex}${hash_hex}")
}

fn verify_password(password: &str, stored: &str) -> bool {
    let parts: Vec<&str> = stored.split('$').collect();
    if parts.len() != 4 || parts[0] != "sha256" {
        // Alte Platzhalter (z. B. "!no-login-yet") lassen keine Anmeldung zu.
        return false;
    }
    let iterations: u32 = match parts[1].parse() {
        Ok(value) => value,
        Err(_) => return false,
    };
    let salt = match hex::decode(parts[2]) {
        Ok(value) => value,
        Err(_) => return false,
    };
    let expected = parts[3];
    let actual = hash_with_salt(password, &salt, iterations);
    // Konstanter Vergleich, um Timing-Angriffe zu erschweren.
    if actual.len() != expected.len() {
        return false;
    }
    actual
        .bytes()
        .zip(expected.bytes())
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

fn hash_with_salt(password: &str, salt: &[u8], iterations: u32) -> String {
    let mut hasher = Sha256::new();
    hasher.update(salt);
    hasher.update(password.as_bytes());
    let mut out = hasher.finalize();
    for _ in 1..iterations {
        let mut hasher = Sha256::new();
        hasher.update(out);
        hasher.update(password.as_bytes());
        out = hasher.finalize();
    }
    hex_encode(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mv(turn: i64, player: &str, x: i64, y: i64) -> MoveDto {
        MoveDto {
            turn,
            player: player.into(),
            location: Location { x, y },
        }
    }

    /// Rot gewinnt senkrecht in Spalte 0 (Zeile 0 = unten).
    fn red_vertical_win() -> Vec<MoveDto> {
        vec![
            mv(1, "red", 0, 0),
            mv(2, "yellow", 1, 0),
            mv(3, "red", 0, 1),
            mv(4, "yellow", 1, 1),
            mv(5, "red", 0, 2),
            mv(6, "yellow", 1, 2),
            mv(7, "red", 0, 3),
        ]
    }

    #[test]
    fn normalises_a_game_name() {
        assert_eq!(normalise_game_name("  Backgammon  ").unwrap(), "backgammon");
        assert_eq!(normalise_game_name("Mensch-Aergere").unwrap(), "mensch-aergere");
    }

    #[test]
    fn rejects_invalid_game_names() {
        for raw in ["", "-start", "end-", "two--hyphens", "with space", "sonder/zeichen"] {
            assert!(normalise_game_name(raw).is_err(), "{raw:?} sollte abgelehnt werden");
        }
    }

    #[test]
    fn accepts_a_real_vertical_win() {
        assert!(validate_moves(&red_vertical_win(), "win", Some("red")).is_ok());
    }

    #[test]
    fn accepts_the_same_win_counted_from_the_top() {
        let moves = vec![
            mv(1, "red", 0, 5),
            mv(2, "yellow", 1, 5),
            mv(3, "red", 0, 4),
            mv(4, "yellow", 1, 4),
            mv(5, "red", 0, 3),
            mv(6, "yellow", 1, 3),
            mv(7, "red", 0, 2),
        ];
        assert!(validate_moves(&moves, "win", Some("red")).is_ok());
    }

    #[test]
    fn rejects_a_win_the_moves_do_not_support() {
        let moves = vec![mv(1, "red", 0, 0)];
        assert!(validate_moves(&moves, "win", Some("red")).is_err());
    }

    #[test]
    fn rejects_the_wrong_winner() {
        assert!(validate_moves(&red_vertical_win(), "win", Some("yellow")).is_err());
    }

    #[test]
    fn rejects_a_floating_disc() {
        let moves = vec![mv(1, "red", 0, 0), mv(2, "yellow", 0, 2)];
        assert!(validate_moves(&moves, "aborted", None).is_err());
    }

    #[test]
    fn rejects_the_same_player_twice() {
        let moves = vec![mv(1, "red", 0, 0), mv(2, "red", 1, 0)];
        assert!(validate_moves(&moves, "aborted", None).is_err());
    }

    #[test]
    fn rejects_moves_after_the_game_was_won() {
        let mut moves = red_vertical_win();
        moves.push(mv(8, "yellow", 2, 0));
        assert!(validate_moves(&moves, "win", Some("red")).is_err());
    }

    #[test]
    fn rejects_an_aborted_game_that_was_already_won() {
        assert!(validate_moves(&red_vertical_win(), "aborted", None).is_err());
    }

    #[test]
    fn a_surrender_picks_the_other_side() {
        assert_eq!(other_side("red"), Some("yellow"));
        assert_eq!(other_side("yellow"), Some("red"));
    }

    #[test]
    fn equal_ratings_gain_and_lose_the_same_amount() {
        assert_eq!(elo_delta(1200, 1200, 1.0), 16);
        assert_eq!(elo_delta(1200, 1200, 0.5), 0);
        assert_eq!(elo_delta(1200, 1200, 0.0), -16);
    }

    #[test]
    fn the_underdog_gains_more_than_the_favourite() {
        assert!(elo_delta(1000, 1400, 1.0) > elo_delta(1400, 1000, 1.0));
        assert!(elo_delta(1000, 1400, 0.0) > elo_delta(1400, 1000, 0.0));
    }

    #[test]
    fn expected_scores_are_complementary() {
        let favourite = expected_score(1600, 1200);
        let underdog = expected_score(1200, 1600);
        assert!((favourite + underdog - 1.0).abs() < 1e-9);
        assert!(favourite > 0.9);
    }

    #[test]
    fn finished_metadata_keeps_the_pauses_and_replaces_the_winner() {
        let current = json!({ "paused_ms": 4200, "paused_at": "2026-10-07T06:11:42Z" });
        let updated = finished_metadata(Some(&current), Some("yellow"));
        assert_eq!(updated["paused_ms"], json!(4200));
        assert_eq!(updated["paused_at"], json!("2026-10-07T06:11:42Z"));
        assert_eq!(updated["winner_side"], json!("yellow"));
    }

    #[test]
    fn finished_metadata_drops_the_winner_on_a_draw() {
        let current = json!({ "winner_side": "red" });
        let updated = finished_metadata(Some(&current), None);
        assert!(updated.get("winner_side").is_none());
    }

    #[test]
    fn finished_metadata_survives_a_missing_json_column() {
        assert_eq!(finished_metadata(None, Some("red")), json!({ "winner_side": "red" }));
    }

    #[test]
    fn now_iso_is_utc_and_readable_again() {
        let value = now_iso();
        let parsed = chrono::DateTime::parse_from_rfc3339(&value)
            .unwrap_or_else(|e| panic!("{value} ist kein RFC 3339: {e}"));
        let drift = (Utc::now() - parsed.with_timezone(&Utc)).num_seconds().abs();
        assert!(drift < 5, "{value} weicht {drift} Sekunden von jetzt ab");
    }

    #[test]
    fn elapsed_is_never_negative() {
        // Ein Zeitstempel aus der Zukunft (Uhr verrueckt) darf nicht negativ werden.
        let future = Utc::now() + chrono::Duration::seconds(30);
        let value = future.format("%Y-%m-%dT%H:%M:%SZ").to_string();
        assert_eq!(elapsed_ms_since(&value), 0);
    }

    #[test]
    fn equal_ratings_start_at_fifty_fifty() {
        assert!((expected_score(1000, 1000) - 0.5).abs() < f64::EPSILON);
        assert_eq!(elo_delta(1000, 1000, 1.0), 16);
        assert_eq!(elo_delta(1000, 1000, 0.0), -16);
        assert_eq!(elo_delta(1000, 1000, 0.5), 0);
    }

    #[test]
    fn a_win_against_a_stronger_player_gains_more() {
        assert!(elo_delta(1000, 1500, 1.0) > elo_delta(1000, 1200, 1.0));
        assert!(elo_delta(1500, 1000, 1.0) < elo_delta(1200, 1000, 1.0));
    }

    #[test]
    fn rated_result_is_zero_sum_and_stays_in_range() {
        let (winner, loser) = rated_result(1000, 1000, 1.0);
        assert_eq!(winner, 1016);
        assert_eq!(loser, 984);
        assert_eq!(winner + loser, 2000);

        let (top, bottom) = rated_result(MAX_RATING, MIN_RATING, 1.0);
        assert!(top <= MAX_RATING);
        assert!(bottom >= MIN_RATING);
    }

    #[test]
    fn a_numeric_path_is_the_session_id() {
        assert_eq!(session_id(Ok(Path("42".to_string()))).unwrap(), 42);
    }

    /// Alte Kennungen aus der Browser-Datenhaltung (`createId("s")`) koennen
    /// nicht in `game_sessions` stehen. Sie sind "unbekannt", nicht "kaputt".
    #[test]
    fn an_old_style_id_is_not_found_not_bad_request() {
        let error = session_id(Ok(Path("s-whsax5".to_string()))).unwrap_err();
        match error {
            ApiError::NotFound(message) => assert!(message.contains("s-whsax5")),
            other => panic!("erwartet NotFound, bekam {other:?}"),
        }
    }

    fn board_mv(turn: i64, player: &str, payload: Value) -> BoardMoveDto {
        BoardMoveDto {
            turn,
            player: player.into(),
            location: None,
            payload: Some(payload),
        }
    }

    fn tictactoe_red_win() -> Vec<BoardMoveDto> {
        vec![
            board_mv(1, "red", json!({ "cell": 0 })),
            board_mv(2, "yellow", json!({ "cell": 3 })),
            board_mv(3, "red", json!({ "cell": 1 })),
            board_mv(4, "yellow", json!({ "cell": 4 })),
            board_mv(5, "red", json!({ "cell": 2 })),
        ]
    }

    #[test]
    fn accepts_a_tictactoe_win() {
        assert!(
            validate_board_moves("tictactoe", &tictactoe_red_win(), "win", Some("red")).is_ok()
        );
    }

    #[test]
    fn rejects_a_tictactoe_win_without_a_line() {
        let moves = vec![
            board_mv(1, "red", json!({ "cell": 0 })),
            board_mv(2, "yellow", json!({ "cell": 3 })),
        ];
        assert!(
            validate_board_moves("tictactoe", &moves, "win", Some("red")).is_err()
        );
    }

    #[test]
    fn rejects_moves_after_a_tictactoe_win() {
        let mut moves = tictactoe_red_win();
        moves.push(board_mv(6, "yellow", json!({ "cell": 8 })));
        assert!(
            validate_board_moves("tictactoe", &moves, "win", Some("red")).is_err()
        );
    }

    #[test]
    fn memory_allows_a_card_to_be_flipped_again_later() {
        let moves = vec![
            board_mv(1, "red", json!({ "card": 0, "symbol": "A" })),
            board_mv(2, "red", json!({ "card": 1, "symbol": "B" })),
            board_mv(3, "yellow", json!({ "card": 0, "symbol": "A" })),
            board_mv(4, "yellow", json!({ "card": 2, "symbol": "A" })),
        ];
        assert!(validate_board_moves("memory", &moves, "aborted", None).is_ok());
    }

    #[test]
    fn memory_rejects_the_same_card_twice_in_one_turn() {
        let moves = vec![
            board_mv(1, "red", json!({ "card": 0, "symbol": "A" })),
            board_mv(2, "red", json!({ "card": 0, "symbol": "A" })),
        ];
        assert!(validate_board_moves("memory", &moves, "aborted", None).is_err());
    }

    #[test]
    fn accepts_coordinate_moves_for_chess() {
        let chess = vec![
            board_mv(1, "red", json!({ "from": [6, 4], "to": [4, 4] })),
            board_mv(2, "yellow", json!({ "from": [1, 4], "to": [3, 4] })),
        ];
        assert!(validate_board_moves("schach", &chess, "aborted", None).is_ok());
    }

    #[test]
    fn rejects_a_coordinate_move_outside_the_board() {
        let moves = vec![board_mv(1, "red", json!({ "from": [0, 0], "to": [8, 0] }))];
        assert!(validate_board_moves("schach", &moves, "aborted", None).is_err());
    }

    #[test]
    fn accepts_a_mensch_win_with_all_tokens_home() {
        let moves: Vec<BoardMoveDto> = (0..4)
            .map(|token| {
                board_mv(
                    token + 1,
                    "red",
                    json!({ "dice": 1, "token": token, "to": "home" }),
                )
            })
            .collect();
        assert!(
            validate_board_moves(
                "mensch-aergere-dich-nicht",
                &moves,
                "win",
                Some("red")
            )
            .is_ok()
        );
    }

    #[test]
    fn rejects_a_mensch_draw() {
        let moves = vec![board_mv(
            1,
            "red",
            json!({ "dice": 6, "token": 0, "to": "bank" }),
        )];
        assert!(
            validate_board_moves("mensch-aergere-dich-nicht", &moves, "draw", None).is_err()
        );
    }

    #[test]
    fn accepts_a_valid_rules_configuration() {
        let rules = json!({
            "engine": "connect-four",
            "tagline": "9×10 · fünf in einer Reihe",
            "description": "Große Variante.",
            "rules": ["Fünf in einer Reihe gewinnt"],
            "accent": "teal",
            "board": { "rows": 10, "cols": 9 },
            "win_length": 5,
            "gravity": true
        });
        assert!(validate_rules_json("test-raster", &rules).is_ok());
    }

    #[test]
    fn rejects_unknown_rules_fields_and_bad_sizes() {
        for rules in [
            json!({ "engine": "schach" }),
            json!({ "engine": "unbekannt" }),
            json!({ "board": { "rows": 2, "cols": 3 } }),
            json!({ "board": { "rows": 5, "cols": 5 }, "win_length": 6 }),
            json!({ "gravity": "ja" }),
            json!({ "rules": "keine Liste" }),
            json!({ "accent": "neon" }),
            json!({ "beliebig": true }),
        ] {
            assert!(
                validate_rules_json("test-raster", &rules).is_err(),
                "{rules} sollte abgelehnt werden"
            );
        }
    }

    #[test]
    fn update_dto_distinguishes_missing_and_null_rules() {
        let missing: UpdateGameTypeDto =
            serde_json::from_value(json!({ "display_name": "X" })).unwrap();
        assert!(missing.rules_json.is_none());

        let cleared: UpdateGameTypeDto =
            serde_json::from_value(json!({ "rules_json": null })).unwrap();
        assert!(matches!(cleared.rules_json, Some(None)));

        let set: UpdateGameTypeDto =
            serde_json::from_value(json!({ "rules_json": { "engine": "grid" } })).unwrap();
        assert!(matches!(set.rules_json, Some(Some(_))));
    }

    #[test]
    fn rejects_a_win_length_larger_than_the_default_board() {
        // Ohne eigenes Brett bleibt es beim 3×3-Raster der `grid`-Vorlage.
        assert!(
            validate_rules_json("test-raster", &json!({ "engine": "grid", "win_length": 4 }))
                .is_err()
        );
        // Die eingebaute Vier-Gewinnt-Vorlage ist 6×7, fünf in einer Reihe passen.
        assert!(
            validate_rules_json("connect-four", &json!({ "win_length": 5 })).is_ok()
        );
    }

    #[test]
    fn validates_a_custom_grid_win() {
        let moves = vec![
            board_mv(1, "red", json!({ "cell": 0 })),
            board_mv(2, "yellow", json!({ "cell": 10 })),
            board_mv(3, "red", json!({ "cell": 1 })),
            board_mv(4, "yellow", json!({ "cell": 11 })),
            board_mv(5, "red", json!({ "cell": 2 })),
            board_mv(6, "yellow", json!({ "cell": 12 })),
            board_mv(7, "red", json!({ "cell": 3 })),
        ];
        let rules = GridRules {
            rows: 5,
            cols: 5,
            win_length: 4,
            gravity: false,
        };
        assert!(validate_grid(&rules, &moves, "win", Some("red")).is_ok());
    }

    #[test]
    fn rejects_a_cell_outside_a_custom_grid() {
        let moves = vec![board_mv(1, "red", json!({ "cell": 25 }))];
        let rules = GridRules {
            rows: 5,
            cols: 5,
            win_length: 4,
            gravity: false,
        };
        assert!(validate_grid(&rules, &moves, "aborted", None).is_err());
    }

    #[test]
    fn validates_gravity_on_a_custom_grid() {
        let moves = vec![
            board_mv(1, "red", json!({ "col": 0 })),
            board_mv(2, "yellow", json!({ "col": 1 })),
            board_mv(3, "red", json!({ "col": 0 })),
            board_mv(4, "yellow", json!({ "col": 1 })),
            board_mv(5, "red", json!({ "col": 0 })),
        ];
        let rules = GridRules {
            rows: 4,
            cols: 4,
            win_length: 3,
            gravity: true,
        };
        assert!(validate_grid(&rules, &moves, "win", Some("red")).is_ok());
    }
}
