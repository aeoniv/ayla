import logging

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from .routes import coach

logging.basicConfig(level=logging.INFO)

app = FastAPI(title="Hayla coaching-agent-service", version="0.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(coach.router)


@app.get("/healthz")
def healthz():
    return {"status": "ok", "service": "coaching-agent-service"}
