from fastapi import APIRouter

router = APIRouter()


@router.post("/{order_id}")
def create_order(order_id: int):
    return {"handler": "create_order"}
