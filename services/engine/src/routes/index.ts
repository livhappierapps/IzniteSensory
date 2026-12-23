import { Router, type IRouter } from "express";
import healthRouter from "./health";
import productsRouter from "./products";
import checkoutRouter from "./checkout";
import aiTokenRouter from "./aiToken";
import grokVisionRouter from "./grokVision";
import musicAnalyzeRouter from "./musicAnalyze";
import hearingRouter from "./hearing";
import capturesRouter from "./captures";
import bridgeRouter from "./bridge";
import downloadRouter from "./download";
import ownerPassRouter from "./ownerPass";

const router: IRouter = Router();

router.use(healthRouter);
router.use(productsRouter);
router.use(checkoutRouter);
router.use(ownerPassRouter);
router.use(aiTokenRouter);
router.use(grokVisionRouter);
router.use(musicAnalyzeRouter);
router.use(hearingRouter);
router.use(capturesRouter);
router.use("/bridge", bridgeRouter);
router.use("/download", downloadRouter);

export default router;
