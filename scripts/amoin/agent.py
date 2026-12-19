#!/usr/bin/env python3
"""Private Groq-backed email copywriter used by the Amoin server worker.

The Node.js backend owns database access and delivery. This process receives a
single bounded JSON request on stdin and returns plain text on stdout; it never
logs prompts, API keys, recipient data, or provider response bodies.
"""

from __future__ import annotations

import json
import re
import sys
import urllib.error
import urllib.request
from typing import Any

MAX_INPUT_BYTES = 24_000
MAX_SUBJECT_LENGTH = 140
MAX_BODY_LENGTH = 5_000
GROQ_CHAT_COMPLETIONS_URL = "https://api.groq.com/openai/v1/chat/completions"
UNVERIFIED_PRICE_PATTERN = re.compile(
    r"(?:\b\d[\d\s.,]*\s*(?:FCFA|CFA|XOF|EUR|euros?)\b|[€$]\s*\d)",
    flags=re.IGNORECASE,
)


def _clean_subject(value: Any) -> str:
    subject = re.sub(r"[\r\n<>]", " ", str(value or ""))
    return re.sub(r"\s+", " ", subject).strip()[:MAX_SUBJECT_LENGTH]


def _clean_body(value: Any) -> str:
    body = str(value or "").replace("\x00", "").strip()
    body = re.sub(
        r"^\s*(?:Bonjour|Bonsoir|Salut)(?:\s+[^,\n]{1,80})?\s*[,!:]\s*",
        "",
        body,
        flags=re.IGNORECASE,
    )
    body = re.sub(r"^\s*(?:Bonjour|Bonsoir|Salut)\s*\r?\n+", "", body, flags=re.IGNORECASE)
    body = re.sub(r"^\s*Je suis Amoin[^.!?\n]*[.!?]\s*", "", body, flags=re.IGNORECASE)
    return body[:MAX_BODY_LENGTH]


def validate_draft(payload: Any) -> dict[str, str]:
    if not isinstance(payload, dict):
        raise ValueError("invalid_draft")

    subject = _clean_subject(payload.get("subject"))
    body = _clean_body(payload.get("body"))
    if not subject or not body:
        raise ValueError("empty_draft")
    return {"subject": subject, "body": body}


def build_messages(task: str, context: dict[str, Any]) -> list[dict[str, str]]:
    if task == "payment_followup":
        payment_status = context.get("payment_status")
        if payment_status not in {"failed", "pending_over_3h"}:
            raise ValueError("invalid_payment_status")
        system = (
            "Tu rédiges les e-mails professionnels de Simix en français. "
            "Retourne uniquement un objet JSON avec les chaînes subject et body. "
            "Utilise un ton professionnel, courtois, précis et naturel; évite le langage familier et les emojis. "
            "Pour un paiement pending_over_3h, dis qu'il est toujours en attente, jamais qu'il a échoué. "
            "Pour failed, indique seulement que la recharge n'a pas abouti, sans inventer de cause. "
            "Demande avec tact si la personne a rencontré une difficulté et propose de contacter le service client. "
            "Le serveur ajoutera la formule de salutation, le prénom, la présentation d'Amoin et sa signature. "
            "Commence directement par le contenu et ne répète pas ces éléments. "
            "N'inclus aucun code, PIN, lien de paiement, montant ou donnée personnelle. Ton clair, humain et concis."
        )
        user = {
            "task": "Rédiger un e-mail de suivi d'une recharge Simix.",
            "payment_status": payment_status,
        }
    elif task == "monthly_campaign":
        system = (
            "Tu rédiges une campagne e-mail professionnelle en français pour Simix, "
            "un service de numéros virtuels et de réception de SMS. Tu es autonome : choisis "
            "toi-même chaque mois une idée et un angle commercial pertinents, puis rédige "
            "l'e-mail sans attendre de thème fourni par l'administrateur. Les campagnes doivent "
            "porter sur les numéros virtuels Simix : leur utilité, l'intérêt d'en avoir un, "
            "la réception de SMS et des exemples d'usages concrets. Mentionne Simix naturellement "
            "et donne envie de découvrir le service, sans pression ni promesse exagérée. "
            "Le serveur ajoutera à la fin des exemples exacts de pays, services et prix tirés "
            "du catalogue Simix; n'invente et ne reformule aucun chiffre, prix, pays, remise, "
            "récompense, condition commerciale, disponibilité, garantie ou fonctionnalité. "
            "N'écris aucun nom de pays ni montant dans le corps : le serveur ajoutera des "
            "exemples vérifiés du catalogue. "
            "N'affirme pas qu'un numéro fonctionne forcément sur tous les services tiers. "
            "Retourne uniquement un objet JSON avec les chaînes subject et body. Choisis une "
            "idée concrète et différente, garde le message concis, professionnel, courtois et "
            "en français soigné, sans langage familier ni emoji. Le serveur ajoute la salutation, "
            "la présentation d'Amoin et sa signature; commence directement par le contenu."
        )
        user = {
            "task": "Choisir et rédiger de façon autonome une campagne commerciale Simix sur les numéros virtuels.",
            "month": str(context.get("month") or "")[:20],
        }
    else:
        raise ValueError("unsupported_task")

    return [
        {"role": "system", "content": system},
        {"role": "user", "content": json.dumps(user, ensure_ascii=False)},
    ]


def generate_draft(request_data: dict[str, Any]) -> dict[str, str]:
    api_key = str(request_data.get("api_key") or "").strip()
    model = str(request_data.get("model") or "").strip()
    if not api_key or not model:
        raise ValueError("provider_not_configured")

    messages = build_messages(str(request_data.get("task") or ""), request_data.get("context") or {})
    request_body = json.dumps(
        {
            "model": model,
            "messages": messages,
            "temperature": 0.35,
            "max_tokens": 700,
            "response_format": {"type": "json_object"},
        },
        ensure_ascii=False,
    ).encode("utf-8")
    request = urllib.request.Request(
        GROQ_CHAT_COMPLETIONS_URL,
        data=request_body,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=25) as response:
            result = json.loads(response.read(96_000).decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, OSError, UnicodeDecodeError, json.JSONDecodeError):
        raise RuntimeError("provider_unavailable") from None

    try:
        content = result["choices"][0]["message"]["content"]
        decoded = json.loads(content)
    except (KeyError, IndexError, TypeError, json.JSONDecodeError):
        raise RuntimeError("invalid_provider_response") from None

    draft = validate_draft(decoded)
    if request_data.get("task") == "monthly_campaign" and UNVERIFIED_PRICE_PATTERN.search(draft["body"]):
        raise ValueError("unverified_campaign_price")
    return draft


def main() -> int:
    try:
        raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
        if len(raw) > MAX_INPUT_BYTES:
            raise ValueError("request_too_large")
        request_data = json.loads(raw.decode("utf-8"))
        if not isinstance(request_data, dict):
            raise ValueError("invalid_request")
        draft = generate_draft(request_data)
        print(json.dumps({"ok": True, **draft}, ensure_ascii=False))
        return 0
    except Exception as error:  # Never expose exception details to logs or callers.
        code = str(error) if isinstance(error, ValueError) else "generation_failed"
        if code not in {
            "invalid_draft",
            "empty_draft",
            "invalid_payment_status",
            "unverified_campaign_price",
            "unsupported_task",
            "provider_not_configured",
            "request_too_large",
            "invalid_request",
        }:
            code = "generation_failed"
        print(json.dumps({"ok": False, "error": code}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
