"""HTTP layer."""
from fastapi import FastAPI

from model import SentimentModel
from postprocess import rank_labels
from preprocess import preprocess_batch
from tokenizer import encode_batch

app = FastAPI()
LABELS = ["negative", "neutral", "positive"]


@app.post("/predict")
async def predict(docs: list[str]):
    model = SentimentModel("weights.pt")
    batch = encode_batch(preprocess_batch(docs), [], 128)
    return {"labels": rank_labels(model.forward(batch), LABELS, 2)}
