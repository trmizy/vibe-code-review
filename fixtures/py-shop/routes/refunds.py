from fastapi import APIRouter

router = APIRouter(prefix="/refunds")


@router.post("/")
async def create_refund(payload: dict):
    """Tạo yêu cầu hoàn tiền."""
    return {"status": "pending", **payload}


@router.api_route("/{refund_id}", methods=["GET", "PUT"])
async def refund_detail(refund_id: int):
    return {"id": refund_id}
