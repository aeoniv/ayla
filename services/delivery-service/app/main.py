import logging

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from .routes import admin, auth, feed, movements, payment, playback

logging.basicConfig(level=logging.INFO)

app = FastAPI(title="Hayla delivery-service", version="0.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "https://studio-3654876024-6b075.web.app",
        "https://ayla-bot.web.app",
        "https://ix64-hayla.web.app",
        "https://ix64-hayla.firebaseapp.com",
        "https://web.telegram.org",
    ],
    allow_origin_regex=r"https?://(localhost|127\.0\.0\.1)(:[0-9]+)?$",
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth.router)
app.include_router(feed.router)
app.include_router(movements.router)
app.include_router(playback.router)
app.include_router(payment.router)
app.include_router(admin.router)


@app.get("/healthz")
def healthz():
    return {"status": "ok", "service": "delivery-service"}
