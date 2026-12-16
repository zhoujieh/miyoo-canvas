export function totalQuantity(cart) {
  return cart.reduce((total, item) => total + item.quantity, 0);
}
