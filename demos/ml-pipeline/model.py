"""Inference wrapper. The forward pass runs in PyTorch, so RUSTEEZ should leave it alone."""
import torch


class SentimentModel:
    def __init__(self, weights_path: str):
        self.model = torch.jit.load(weights_path)
        self.model.eval()

    def forward(self, batch: list[list[int]]):
        ids = torch.tensor(batch, dtype=torch.long)
        with torch.no_grad():
            logits = self.model(ids)
        return torch.softmax(logits, dim=-1).tolist()
