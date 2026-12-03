package walk

type Node struct{ Kids []Node }

func Tree(n Node, d int) int {
	s := d
	for _, k := range n.Kids {
		s += Tree(k, d+1)
	}
	return s + f0(d)
}

func f0(n int) int {
	if n > 0 {
		return g0(n)
	}
	return f1(n + 1)
}

func f1(n int) int {
	if n > 1 {
		return g1(n)
	}
	return f2(n + 1)
}

func f2(n int) int {
	if n > 2 {
		return g2(n)
	}
	return f0(n + 1) + Tree(Node{}, n)
}

func g0(n int) int {
	if n%2 == 0 {
		return g1(n / 2)
	}
	return n
}

func g1(n int) int {
	if n%2 == 0 {
		return g2(n / 2)
	}
	return n
}

func g2(n int) int {
	if n%2 == 0 {
		return g3(n / 2)
	}
	return n
}

func g3(n int) int {
	if n%2 == 0 {
		return g4(n / 2)
	}
	return n
}

func g4(n int) int {
	if n%2 == 0 {
		return g5(n / 2)
	}
	return n
}

func g5(n int) int {
	if n%2 == 0 {
		return g6(n / 2)
	}
	return n
}

func g6(n int) int {
	if n%2 == 0 {
		return g7(n / 2)
	}
	return n
}

func g7(n int) int {
	if n%2 == 0 {
		return g8(n / 2)
	}
	return n
}

func g8(n int) int {
	if n%2 == 0 {
		return g9(n / 2)
	}
	return n
}

func g9(n int) int {
	if n%2 == 0 {
		return g10(n / 2)
	}
	return n
}

func g10(n int) int {
	if n%2 == 0 {
		return g11(n / 2)
	}
	return n
}

func g11(n int) int {
	if n%2 == 0 {
		return g12(n / 2)
	}
	return n
}

func g12(n int) int {
	if n%2 == 0 {
		return g13(n / 2)
	}
	return n
}

func g13(n int) int {
	if n%2 == 0 {
		return g14(n / 2)
	}
	return n
}

func g14(n int) int {
	if n%2 == 0 {
		return g15(n / 2)
	}
	return n
}

func g15(n int) int {
	if n%2 == 0 {
		return g16(n / 2)
	}
	return n
}

func g16(n int) int {
	if n%2 == 0 {
		return g17(n / 2)
	}
	return n
}

func g17(n int) int {
	if n%2 == 0 {
		return g18(n / 2)
	}
	return n
}

func g18(n int) int {
	if n%2 == 0 {
		return g19(n / 2)
	}
	return n
}

func g19(n int) int {
	if n%2 == 0 {
		return g20(n / 2)
	}
	return n
}

func g20(n int) int {
	if n%2 == 0 {
		return g21(n / 2)
	}
	return n
}

func g21(n int) int {
	if n%2 == 0 {
		return g22(n / 2)
	}
	return n
}

func g22(n int) int {
	if n%2 == 0 {
		return g23(n / 2)
	}
	return n
}

func g23(n int) int {
	if n%2 == 0 {
		return g24(n / 2)
	}
	return n
}

func g24(n int) int {
	if n%2 == 0 {
		return g25(n / 2)
	}
	return n
}

func g25(n int) int {
	if n%2 == 0 {
		return g26(n / 2)
	}
	return n
}

func g26(n int) int {
	if n%2 == 0 {
		return g27(n / 2)
	}
	return n
}

func g27(n int) int {
	if n%2 == 0 {
		return g28(n / 2)
	}
	return n
}

func g28(n int) int {
	if n%2 == 0 {
		return g29(n / 2)
	}
	return n
}

func g29(n int) int {
	if n%2 == 0 {
		return g30(n / 2)
	}
	return n
}

func g30(n int) int {
	if n%2 == 0 {
		return g31(n / 2)
	}
	return n
}

func g31(n int) int {
	if n%2 == 0 {
		return g32(n / 2)
	}
	return n
}

func g32(n int) int {
	if n%2 == 0 {
		return g33(n / 2)
	}
	return n
}

func g33(n int) int {
	if n%2 == 0 {
		return g34(n / 2)
	}
	return n
}

func g34(n int) int {
	if n%2 == 0 {
		return g35(n / 2)
	}
	return n
}

func g35(n int) int {
	if n%2 == 0 {
		return g36(n / 2)
	}
	return n
}

func g36(n int) int {
	if n%2 == 0 {
		return g37(n / 2)
	}
	return n
}

func g37(n int) int {
	if n%2 == 0 {
		return g38(n / 2)
	}
	return n
}

func g38(n int) int {
	if n%2 == 0 {
		return g39(n / 2)
	}
	return n
}

func g39(n int) int {
	if n%2 == 0 {
		return g40(n / 2)
	}
	return n
}

func g40(n int) int {
	if n%2 == 0 {
		return g41(n / 2)
	}
	return n
}

func g41(n int) int {
	if n%2 == 0 {
		return g42(n / 2)
	}
	return n
}

func g42(n int) int {
	if n%2 == 0 {
		return g43(n / 2)
	}
	return n
}

func g43(n int) int {
	if n%2 == 0 {
		return g44(n / 2)
	}
	return n
}

func g44(n int) int {
	if n%2 == 0 {
		return g45(n / 2)
	}
	return n
}

func g45(n int) int {
	if n%2 == 0 {
		return g46(n / 2)
	}
	return n
}

func g46(n int) int {
	if n%2 == 0 {
		return g47(n / 2)
	}
	return n
}

func g47(n int) int {
	if n%2 == 0 {
		return g48(n / 2)
	}
	return n
}

func g48(n int) int {
	if n%2 == 0 {
		return g49(n / 2)
	}
	return n
}

func g49(n int) int {
	if n%2 == 0 {
		return g0(n / 2)
	}
	return n
}
